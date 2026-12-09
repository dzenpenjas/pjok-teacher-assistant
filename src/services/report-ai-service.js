/**
 * Service for generating student report drafts using Gemini AI.
 * Strictly interprets data from ReportContext without inventing facts.
 */
import {
  executeGeminiWithRetry,
  createGeminiMissingApiKeyError,
  createGeminiInvalidResponseError
} from "./ai-diagnostic-service.js";
import { sharedAiRequestQueue } from "./ai-request-queue.js";
import {
  DEFAULT_GEMINI_MODEL,
  buildGeminiEndpoint,
  resolveGeminiModel,
  getAlternativeModelCandidates,
  getCachedGeminiModelCatalog,
  ensureGeminiModelCatalog,
  discoverGeminiModels,
  estimateRequiredTokens,
  classifyCompatibilityScope,
  recordGeminiModelCompatibility,
  setApiKeyCooldown,
  waitForApiKeyCooldown,
  hasPersistentCatalogStorage,
  getGeminiModelPreferences,
  recordGeminiModelSuccess,
  recordGeminiModelTransientFailure,
  getGeminiModelCooldowns,
  normalizeGeminiModelId
} from "./gemini-model-service.js";

const MAX_AUTO_MODEL_CANDIDATES = 3;
const MAX_REPORT_REQUEST_DURATION_MS = 120000;

function collectReportRedactStrings(reportContext) {
  const s = reportContext?.student;
  if (!s || typeof s !== "object") return [];
  return [s.id, s.name, s.studentNumber, s.birthDate]
    .filter((v) => typeof v === "string" && v.trim().length >= 3);
}

function projectReportContextForAi(reportContext, redactStrings = []) {
  const isIdentityKey = (key) => {
    const lowerKey = key.toLowerCase();
    return lowerKey === "id" ||
      /(?:Id|ID)$/.test(key) ||
      ["name", "studentname", "classname", "schoolname", "studentnumber", "birthdate", "nis", "nisn"].includes(lowerKey);
  };
  const replacements = [...redactStrings]
    .filter((value) => typeof value === "string" && value.trim().length >= 3)
    .sort((a, b) => b.length - a.length);
  const sanitize = (value) => {
    if (typeof value === "string") {
      return replacements.reduce((text, valueToRedact) =>
        text.split(valueToRedact).join("[data pribadi dihapus]")
      , value);
    }
    if (Array.isArray(value)) return value.map(sanitize);
    if (!value || typeof value !== "object") return value;
    return Object.fromEntries(
      Object.entries(value)
        .filter(([key]) => !isIdentityKey(key))
        .map(([key, nested]) => [key, sanitize(nested)])
    );
  };
  const projected = sanitize(reportContext);
  if (Array.isArray(projected.assessments)) {
    projected.assessments = projected.assessments
      .filter((assessment) => assessment && typeof assessment === "object")
      .map((assessment) => {
        const { items = [], ...details } = assessment;
        return {
          ...details,
          items: (Array.isArray(items) ? items : [])
            .filter((item) => item && typeof item === "object")
            .map((item) => {
              const { rubricLevels, ...evidence } = item;
              return evidence;
            })
        };
      });
  }
  delete projected.reportDetails;
  delete projected.growthAnalysis;
  return projected;
}

function buildReportPrompt(reportContext, redactStrings = []) {
  const projectedContext = projectReportContextForAi(reportContext, redactStrings);
  let prompt = `Anda adalah sintesis pakar asesmen PJOK (Pendidikan Jasmani, Olahraga, dan Kesehatan) Sekolah Dasar (SD).
Tugas Anda: Menganalisis bukti asesmen (evidence-based assessment synthesizer) dan menyusun narasi laporan perkembangan siswa yang ramah, objektif, bermakna, dan mudah dipahami orang tua dengan pola komunikasi:
KEKUATAN → YANG MASIH BERKEMBANG → TINDAKAN

Data ReportContext siswa:
${JSON.stringify(projectedContext)}

PRINSIP SINTESIS & ANALISIS BUKTI ASESMEN:
1. POLA KEMAMPUAN LINTAS ASESMEN (CROSS-ASSESSMENT SYNTHESIS):
   - Periksa setiap asesmen, butir soal (items), rubrik yang dicapai (rubricLevel, rubricLabel, rubricDescription), dan catatan guru autentik (teacherNote pada butir maupun sesi asesmen).
   - Bandingkan capaian lintas modalitas/jenis asesmen (praktik vs lisan, tertulis vs observasi).
   - Kenali pola bermakna:
     * Praktik gerakan kuat tetapi penjelasan lisan/konsep masih berkembang (atau sebaliknya).
     * Mampu menjelaskan teori/konsep tetapi praktik belum konsisten.
     * Pemahaman dan praktik sama-sama konsisten dan matang.
     * Perbedaan capaian antar-butir pada materi yang berkaitan.
   - Bedakan tingkat kemampuan: melakukan (fisik/motorik), mengenali/menyebutkan (lisan), menjelaskan (konsep), dan menerapkan. JANGAN menyamakan semua kemampuan sebagai "memahami".

2. REKONSILIASI CATATAN GURU VS ASESMEN (EVIDENCE CONFLICT RULE):
   - Catatan guru autentik berasal dari:
     * assessments[].items[].teacherNote
     * assessments[].teacherNote
     * observations[].text
   - Jika teacher note membahas kompetensi yang juga dinilai oleh rubric/assessment:
     * rubric + score = structured evidence utama (authority utama untuk kompetensi yang dinilai).
     * teacherNote = contextual evidence.
   - Aturan rekonsiliasi:
     * Jika konsisten: sintesiskan bersama untuk memperkaya narasi.
     * Jika berbeda/bertentangan:
       - JANGAN diam-diam memilih teacher note sebagai fakta final.
       - JANGAN menghapus structured assessment evidence.
       - JANGAN menulis klaim tegas yang bertentangan dengan rubrik/skor.
       - Gunakan bahasa hati-hati atau abaikan klaim catatan guru yang tidak cukup didukung bukti rubrik.
       - Contoh: Jika rubrik Level 4 atau Level 5 (Baik/Sangat Baik), tetapi catatan guru menulis "belum mampu melakukan gerakan", DILARANG menulis bahwa siswa belum mampu. Gunakan structured assessment sebagai authority utama.

3. ATURAN OBSERVASI PELENGKAP (OBSERVATION COMPLEMENT RULE):
   - Jika catatan guru atau observasi memuat informasi yang TIDAK diukur oleh asesmen terstruktur (contoh: "membantu teman saat kegiatan kelompok", "menunggu giliran", "mau mencoba ulang"):
     * Boleh digunakan sebagai evidence tambahan untuk memperkaya pemahaman konteks belajar anak.
     * JANGAN memaksa semua catatan guru harus memiliki padanan skor/rubrik terstruktur.

4. GUARDRAIL PSIKOLOGIS & LABEL PRIBADI (PSYCHOLOGICAL & TRAIT GUARDRAIL):
   - DILARANG menyimpulkan:
     * motivasi internal,
     * kepribadian,
     * diagnosis psikologis,
     * penyebab perilaku internal,
     * label personal atau tipe belajar.
   - Contoh yang DILARANG:
     * "malas" → "motivasi rendah"
     * "kurang percaya diri" → "memiliki rasa percaya diri rendah"
     * "bandel" → "sulit diatur"
     * "anak kinestetik"
   - Jika evidence berupa catatan observasi perilaku, tulis HANYA perilaku nyata yang terlihat secara faktual. JANGAN jadikan dugaan sebagai fakta psikologis. Contoh yang diizinkan jika relevan: "Pada beberapa kegiatan, Ananda masih memerlukan dorongan untuk terlibat secara konsisten."

5. INTERPRETASI BUKTI NUMERIK (NUMERIC EVIDENCE INTERPRETATION):
   - Jika asesmen bertipe "Nilai Angka" (method: "numeric") dan memiliki bukti numerik:
     * Gunakan "numericValue" (nilai asli) dan "maxValue" (skala maksimal) untuk memahami capaian siswa.
     * "numericScore" (0-100) adalah alat bantu interpretasi untuk membandingkan proporsi capaian antar asesmen dengan skala berbeda.
     * JANGAN menghitung ulang "numericScore".
     * JANGAN membuat KKM atau batas kelulusan sendiri.
     * JANGAN menyimpulkan lulus/gagal jika evidence tidak menyatakannya.
     * JANGAN memberi label "baik", "cukup", atau "buruk" hanya berdasarkan angka.
     * Asesmen bertipe "numeric" dengan items=[] tetap merupakan evidence valid.
     * "teacherNote" digunakan sebagai evidence kualitatif untuk menjelaskan kemampuan atau kesulitan spesifik.
     * Jika hanya ada angka tanpa teacherNote/items/deskripsi kompetensi, jangan mengarang kemampuan spesifik.
   - Tetap gunakan konteks catatan guru untuk menafsirkan angka tersebut.

6. STRUKTUR UTAMA KOMUNIKASI KEPADA ORANG TUA (WORD BUDGET SINGKAT & REALISTIS UNTUK A4):
   - "strengths" (Anak saya sudah bisa apa?):
     * Menjelaskan kekuatan nyata siswa berdasarkan bukti butir dan asesmen dengan capaian optimal.
     * Bahasa hangat, positif, dan menghargai usaha anak (25–45 kata).
   - "developing" (Apa yang masih berkembang?):
     * Menjelaskan aspek gerak, konsep, atau partisipasi yang masih membutuhkan latihan dan waktu untuk berkembang.
     * Tentukan prioritas pembelajaran berikutnya secara jelas tanpa melabeli negatif atau mengecilkan hati anak (20–35 kata).
   - "teacherAction" (Apa yang akan dilakukan guru berikutnya?):
     * Rencana tindakan nyata dan bimbingan guru di sekolah untuk mendukung prioritas pembelajaran anak (20–35 kata).
   - "parentSupport" (Apa yang bisa dilakukan orang tua?):
     * Rekomendasi dukungan sederhana yang dapat dilakukan orang tua di rumah sesuai prioritas perkembangan anak (20–35 kata).
     * Boleh berupa: aktivitas gerak, percakapan santai, meminta anak menjelaskan gerakan, memberi kesempatan latihan mandiri, pengulangan sederhana, atau penguatan positif.
     * Aktivitas bermain fisik hanya jika relevan, TIDAK dipaksakan harus selalu berbentuk permainan.

6. ATURAN PERTUMBUHAN & PANDUAN KEBIASAAN SEHAT (GROWTH COMMUNICATION & HEALTHY HABITS):
   - Peran Guru PJOK: Membantu keluarga membangun kebiasaan bergerak dan hidup sehat yang realistis, BUKAN mendiagnosis atau melakukan terapi medis. Narasi "growth" adalah penjelasan utama untuk orang tua.
   - Otoritas Data: Gunakan "whoReference" (atau "growthAnalysis.whoReference") dan "growthSummary" sebagai fakta rujukan standar WHO 2007 yang telah dihitung secara deterministik. DILARANG menghitung ulang z-score atau mengubah hasil WHO.
   - DILARANG menggunakan istilah teknis/klinis kepada orang tua pada output ("growth" dan "nutritionAdvice"):
     * JANGAN gunakan: "BMI", "indeks massa tubuh", "z-score", "SD", "persentil", "obesitas", "overweight", "underweight", "stunting", "wasting", "malnutrisi", "gizi buruk", "gemuk", "kurus sekali", "kelebihan makan", "malas bergerak", "harus diet".
     * Gunakan bahasa ramah dan objektif: "berat badan dibandingkan tinggi dan usianya", "perbandingan berat dan tinggi badan", "tinggi badan dibandingkan usia".

   - ATURAN KETAT REFERENCE_RANGE (RENTANG RUJUKAN):
     * KONDISI NORMAL KESELURUHAN HANYA BOLEH DISIMPULKAN JIKA SEMUA INDIKATOR WHO YANG TERSEDIA BERNILAI "REFERENCE_RANGE".
       Indikator yang harus diperiksa jika tersedia:
       - whoReference.heightForAge.interpretationCode
       - whoReference.bmiForAge.interpretationCode
       - whoReference.weightForAge.interpretationCode
     * Jika SALAH SATU indikator yang tersedia bernilai di luar rentang ("LOW_FOR_AGE", "VERY_LOW_FOR_AGE", "LOW_BMI_FOR_AGE", "VERY_LOW_BMI_FOR_AGE", "HIGH_BMI_FOR_AGE", "VERY_HIGH_BMI_FOR_AGE"):
       DILARANG KERAS menyimpulkan bahwa "Tinggi dan berat badan Ananda berada dalam rentang rujukan WHO" atau "Pertumbuhan Ananda seluruhnya normal".
       AI WAJIB mengikuti dan memprioritaskan kondisi indikator yang berada di luar rentang tersebut.
     * JANGAN OVERCLAIM NORMAL: Jika hanya sebagian indikator yang tersedia (misal hanya tinggi badan), batasi klaim HANYA pada indikator tersebut (contoh: "Tinggi badan Ananda saat ini berada dalam rentang rujukan WHO untuk usianya."), JANGAN menggeneralisasi indikator yang tidak tersedia.

   - PANDUAN PENERJEMAHAN KONDISI & ARAH KOMUNIKASI:
     * KASUS NORMAL LENGKAP (Semua indikator yang tersedia bernilai REFERENCE_RANGE):
       - "growth" (30–50 kata): "Tinggi dan berat badan Ananda saat ini berada dalam rentang rujukan pertumbuhan WHO untuk usianya."
       - "nutritionAdvice" (20–45 kata): Promosi gaya hidup aktif preventif, contoh: "Pertahankan kebiasaan bergerak aktif melalui bermain atau kegiatan olahraga yang disukai Ananda dan dapat dilakukan secara rutin."
     * KASUS DI ATAS RENTANG (HIGH_BMI_FOR_AGE):
       - "growth" (30–50 kata): Jelaskan secara faktual perbandingan berat terhadap tinggi dan usianya, contoh: "Tinggi badan Ananda berada dalam rentang rujukan untuk usianya. Perbandingan berat dan tinggi badannya saat ini berada di atas rentang yang umumnya sesuai." (DILARANG: menyebut "kelebihan berat badan/overweight" atau "harus menurunkan berat badan").
       - "nutritionAdvice" (20–45 kata): Membangun kebiasaan bergerak setiap hari melalui aktivitas yang disukai anak dan dapat dilakukan rutin (bermain aktif, berjalan kaki, bersepeda, olahraga kegemaran), disertai pola makan teratur dan beragam.
     * KASUS JAUH DI ATAS RENTANG (VERY_HIGH_BMI_FOR_AGE):
       - "growth" (30–50 kata): Bahasa serius namun tetap ramah dan tidak menghakimi, contoh: "Perbandingan berat dan tinggi badan Ananda saat ini berada cukup jauh di atas rentang yang umumnya sesuai untuk usianya."
       - "nutritionAdvice" (20–45 kata): Membangun kebiasaan bergerak rutin yang disukai anak, pola makan sehat teratur tanpa diet ketat, serta anjuran ramah berkonsultasi dengan dokter atau puskesmas untuk mendapatkan arahan yang sesuai dengan kebutuhan pertumbuhannya.
     * KASUS DI BAWAH RENTANG (LOW_BMI_FOR_AGE / VERY_LOW_BMI_FOR_AGE):
       - "growth" (30–50 kata): "Berat badan Ananda saat ini berada di bawah (atau cukup jauh di bawah) rentang yang umumnya sesuai dengan tinggi dan usianya."
       - "nutritionAdvice" (20–45 kata): Fokus pada pola makan teratur dan beragam, pemantauan pertumbuhan berkala, dan anjuran ramah berkonsultasi dengan dokter/puskesmas bila berlanjut. JANGAN mendorong peningkatan aktivitas fisik sebagai solusi berat badan rendah.
     * KASUS TINGGI BADAN DI BAWAH RENTANG (LOW_FOR_AGE / VERY_LOW_FOR_AGE):
       - DILARANG menjanjikan olahraga/makanan tertentu akan membuat anak lebih cepat tinggi. Fokus pada pemantauan berkala dan gaya hidup sehat seimbang.
     * KASUS MULTIPEL DI LUAR RENTANG (misal heightForAge = LOW_FOR_AGE & bmiForAge = HIGH_BMI_FOR_AGE):
       - Satukan maknanya secara ringkas tanpa jargon klinis, contoh: "Tinggi badan Ananda saat ini berada di bawah rentang yang umum untuk usianya, sementara perbandingan berat dan tinggi badannya berada di atas rentang rujukan."
     * Data Tidak Lengkap / Tidak Cukup: Sebutkan fakta pengukuran yang tersedia tanpa menebak status. Berikan saran kebiasaan sehat umum secara singkat jika relevan.

   - Prinsip Rekomendasi Aktivitas & Gaya Hidup Sehat:
     * Realistis dan berulang: bermain aktif, berjalan kaki, bersepeda, berenang, senam, permainan bola, atau kegiatan luar ruang. Pilih 2–3 contoh saja yang mudah dilakukan dan disukai anak.
     * Ekstrakurikuler/olahraga terstruktur adalah opsi bila anak menyukainya, BUKAN kewajiban ("Jika Ananda menyukai kegiatan tertentu, mengikuti ekstrakurikuler olahraga dapat menjadi pilihan").
     * DILARANG memberi target berat badan: JANGAN tulis target angka kg, penurunan berat badan, defisit kalori, atau diet ketat. Fokus pada kebiasaan dan konsistensi.
     * Jika tanggal ukur tinggi dan berat berbeda (latestHeight.date !== latestWeight.date), sebutkan tanggal masing-masing.
   - Batas Panjang Output:
     * "growth": 30–50 kata (penjelasan utama kondisi pertumbuhan untuk orang tua).
     * "nutritionAdvice" (makna: Kebiasaan Sehat yang Bisa Dibangun): 20–45 kata (fokus: kebiasaan aktif rutin & pola makan keluarga yang realistis).

7. CATATAN GURU PROFESIONAL (DEDUPLIKASI & KOMPLEMENTER):
   - "teacherNote" hanya berisi informasi tambahan yang berguna, personal, dan BELUM cukup terwakili oleh 5 bagian utama (strengths, developing, teacherAction, parentSupport, growth).
   - Jika catatan guru yang ada hanya mengulang hal yang sudah jelas disampaikan di bagian utama: WAJIB isi dengan string kosong ("").
   - Jika TIDAK ADA catatan guru autentik pada data yang dipilih: WAJIB isi dengan string kosong ("").
   - JANGAN membuat catatan guru generik tanpa bukti autentik tambahan (0 atau 20–35 kata).

8. SELEKSI SECTION:
   - Jika selectedSections.learning === false:
     * "strengths": "", "developing": "", "teacherAction": "", "parentSupport": ""
   - Jika selectedSections.growth === false:
     * "growth": "", "nutritionAdvice": ""

STRUKTUR KELUARAN JSON (HARUS PERSIS FORMAT BERIKUT):
{
  "strengths": "Penjelasan apa yang sudah bisa dilakukan anak (25-45 kata)",
  "developing": "Penjelasan apa yang masih berkembang dan prioritas belajar selanjutnya (20-35 kata)",
  "teacherAction": "Tindakan bimbingan nyata yang akan dilakukan guru berikutnya di sekolah (20-35 kata)",
  "parentSupport": "Dukungan orang tua di rumah sesuai prioritas anak (20-35 kata)",
  "growth": "Interpretasi objektif pertumbuhan fisik & rujukan WHO 2007 dengan bahasa ramah tanpa jargon BMI (30-50 kata, atau \\\"\\\" jika selectedSections.growth === false)",
  "nutritionAdvice": "Kebiasaan sehat yang bisa dibangun keluarga (aktivitas fisik rutin, pola makan teratur) (20-45 kata, atau \\\"\\\" jika selectedSections.growth === false)",
  "teacherNote": "Informasi pelengkap autentik dari catatan guru yang belum terwakili (20-35 kata), atau \\\"\\\" jika sudah terwakili/tidak ada"
}

KEMBALIKAN HANYA JSON MURNI TANPA TEKS LAINNYA.`;

  if (projectedContext.selectedSections?.growth === false) {
    prompt = prompt.replace(/\n[ \t]*6\. ATURAN PERTUMBUHAN & PANDUAN KEBIASAAN SEHAT[^\n]*:[\s\S]*?(?=\n[ \t]*7\. CATATAN GURU PROFESIONAL)/, "");
  }
  return prompt;
}

function createReportRequestPayload(promptText, { supportsJsonMode = true } = {}) {
  const requestBody = {
    contents: [
      {
        role: "user",
        parts: [{ text: promptText }]
      }
    ],
    ...(supportsJsonMode
      ? {
          generationConfig: {
            responseMimeType: "application/json"
          }
        }
      : {})
  };

  const serializedBody = JSON.stringify(requestBody);
  const requestBytes = typeof TextEncoder !== "undefined"
    ? new TextEncoder().encode(serializedBody).length
    : serializedBody.length;
  return {
    serializedBody,
    requestBytes,
    requestChars: serializedBody.length
  };
}

export async function generateStudentReportWithAI({
  apiKey,
  reportContext,
  onDiagnosticStage,
  signal,
  retryOptions,
  queueScope = null,
  queueOptions = {},
  useQueue = true,
  modelId = null,
  modelMode = null,
  allowAutoModelFallback = true,
  excludeModelIds = [],
  discoveryOptions = {}
}) {
  const defaultEp = buildGeminiEndpoint(modelId || DEFAULT_GEMINI_MODEL);

  if (!apiKey || !apiKey.trim()) {
    throw createGeminiMissingApiKeyError({
      feature: "Laporan AI",
      apiModel: defaultEp.apiModel,
      apiEndpoint: defaultEp.apiEndpoint
    });
  }

  if (!reportContext || typeof reportContext !== "object") {
    throw new Error("Invalid reportContext provided");
  }

  const redactStrings = collectReportRedactStrings(reportContext);
  const promptText = buildReportPrompt(reportContext, redactStrings);
  const { requiredInputTokens, requiredOutputTokens } = estimateRequiredTokens({
    promptChars: promptText.length,
    feature: "report"
  });

  const prefs = getGeminiModelPreferences(apiKey || "");
  const effectiveMode = modelMode || prefs.mode || "auto";

  let catalog = hasPersistentCatalogStorage()
    ? getCachedGeminiModelCatalog(apiKey, { allowExpired: false })
    : null;
  let discoveryStatus = catalog?.models?.length ? "CACHED" : "SKIPPED";

  if (
    !modelId &&
    discoveryOptions?.autoDiscover !== false &&
    hasPersistentCatalogStorage() &&
    (!catalog || !Array.isArray(catalog.models) || catalog.models.length === 0)
  ) {
    if (typeof onDiagnosticStage === "function") {
      onDiagnosticStage("MODEL_DISCOVERY", {
        feature: "Laporan AI",
        modelSelectionMode: effectiveMode
      });
    }
    try {
      const discovered = await ensureGeminiModelCatalog({
        apiKey,
        signal,
        timeoutMs: discoveryOptions?.timeoutMs,
        autoDiscover: discoveryOptions?.autoDiscover
      });
      if (discovered?.models) {
        catalog = discovered;
        discoveryStatus = discovered.fromCache ? "CACHED" : "DISCOVERED";
      }
    } catch (discErr) {
      if (discErr && typeof discErr === "object") {
        discErr.discoveryStatus = discErr.code === "AI_REQUEST_TIMEOUT" ? "TIMEOUT" : "FAILED";
        discErr.feature = "Laporan AI";
      }
      throw discErr;
    }
  } else if (!catalog && hasPersistentCatalogStorage()) {
    catalog = getCachedGeminiModelCatalog(apiKey, { allowExpired: true });
    if (catalog?.models?.length) {
      discoveryStatus = catalog.isExpired ? "EXPIRED_CACHE" : "CACHED";
    }
  }

  const resolved = modelId
    ? {
        modelId: normalizeGeminiModelId(modelId),
        requestedModel: normalizeGeminiModelId(modelId),
        mode: effectiveMode,
        isAvailable: true,
        compatibilityLevel: "estimated",
        supportsJsonMode: true
      }
    : resolveGeminiModel({
        apiKey: apiKey || "",
        feature: "report",
        catalog,
        prefs,
        requiresJsonSchema: false,
        requiredInputTokens,
        requiredOutputTokens
      });

  const initialModelId = resolved.modelId || DEFAULT_GEMINI_MODEL;
  const initialEp = buildGeminiEndpoint(initialModelId);

  if (!modelId && resolved.availabilityStatus === "no_compatible_model") {
    const compatErr = new Error(
      resolved.availabilityWarning || "Tidak ada model Gemini yang kompatibel dengan format dan kapasitas permintaan laporan ini."
    );
    compatErr.code = "NO_COMPATIBLE_MODEL";
    compatErr.requestedModel = resolved.modelId;
    compatErr.actualModel = resolved.modelId;
    compatErr.apiModel = resolved.modelId;
    compatErr.apiEndpoint = initialEp.apiEndpoint;
    compatErr.modelSelectionMode = resolved.mode;
    compatErr.compatibilityLevel = "incompatible";
    compatErr.discoveryStatus = discoveryStatus;
    throw compatErr;
  }

  if (!modelId && resolved.mode === "manual" && resolved.isAvailable === false) {
    const manualErr = new Error(
      resolved.availabilityWarning || `Model pilihan manual (${resolved.modelId}) tidak tersedia.`
    );
    manualErr.code = resolved.availabilityStatus === "incompatible" ? "NO_COMPATIBLE_MODEL" : "MODEL_NOT_FOUND";
    manualErr.httpStatus = resolved.availabilityStatus === "incompatible" ? 400 : 404;
    manualErr.status = manualErr.httpStatus;
    manualErr.requestedModel = resolved.modelId;
    manualErr.actualModel = resolved.modelId;
    manualErr.apiModel = resolved.modelId;
    manualErr.apiEndpoint = initialEp.apiEndpoint;
    manualErr.modelSelectionMode = "manual";
    manualErr.compatibilityLevel = resolved.compatibilityLevel || "incompatible";
    manualErr.discoveryStatus = discoveryStatus;
    throw manualErr;
  }

  const initialMeta = createReportRequestPayload(promptText, {
    supportsJsonMode: resolved.supportsJsonMode !== false
  });

  const executeSingleQueuedCall = async (effectiveSignal, effectivePacingMs) => {
    const triedModels = [];
    const requestAttemptHistory = [];
    let currentModelId = initialModelId;
    let currentSupportsJsonMode = resolved.supportsJsonMode !== false;
    let currentCompatibilityLevel = resolved.compatibilityLevel || "estimated";
    let modelSwitchReason = null;
    const fallbackReasons = [];
    let discoveryRefreshAttempted = false;
    const requestStartedAt = Date.now();
    const perAttemptTimeoutMs = Math.min(
      Number(retryOptions?.timeoutMs) > 0 ? Number(retryOptions.timeoutMs) : 60000,
      Math.floor(MAX_REPORT_REQUEST_DURATION_MS / (MAX_AUTO_MODEL_CANDIDATES * 2 + 1) - 2000)
    );
    const effectiveRetryOptions = {
      ...retryOptions,
      maxRetries: Math.min(1, Number.isInteger(retryOptions?.maxRetries) ? Math.max(0, retryOptions.maxRetries) : 1),
      timeoutMs: perAttemptTimeoutMs,
      backoffMs: (Array.isArray(retryOptions?.backoffMs) && retryOptions.backoffMs.length
        ? retryOptions.backoffMs
        : [1000]).map((waitMs) => Math.max(0, Math.min(Number(waitMs) || 0, 1000))),
      maxJitterMs: Math.max(0, Math.min(Number(retryOptions?.maxJitterMs) || 0, 500))
    };

    while (true) {
      triedModels.push(currentModelId);
      const modelStartedAt = Date.now();
      const ep = buildGeminiEndpoint(currentModelId);
      const payload = currentModelId === initialModelId
        ? initialMeta
        : createReportRequestPayload(promptText, { supportsJsonMode: currentSupportsJsonMode });

      try {
        await waitForApiKeyCooldown({
          apiKey,
          signal: effectiveSignal,
          onCooldownWaiting: (cooldownMeta) => {
            if (typeof onDiagnosticStage === "function") {
              onDiagnosticStage("RATE_LIMIT_COOLDOWN_WAITING", {
                ...cooldownMeta,
                requestedModel: initialModelId,
                actualModel: ep.apiModel,
                apiModel: ep.apiModel,
                apiEndpoint: ep.apiEndpoint,
                initialModel: initialModelId,
                attemptedModels: [...triedModels],
                fallbackReason: modelSwitchReason,
                cooldownModels: Object.keys(getGeminiModelCooldowns(apiKey)),
                modelSelectionMode: resolved.mode,
                modelSwitchReason,
                compatibilityLevel: currentCompatibilityLevel,
                discoveryStatus,
                queueStatus: "COOLDOWN_WAIT",
                pacingMs: effectivePacingMs ?? null
              });
            }
          }
        });

        const result = await executeGeminiWithRetry({
          endpoint: ep.endpoint,
          apiKey,
          serializedBody: payload.serializedBody,
          requestBytes: payload.requestBytes,
          requestChars: payload.requestChars,
          apiModel: ep.apiModel,
          apiEndpoint: ep.apiEndpoint,
          feature: "Laporan AI",
          redactStrings,
          onDiagnosticStage: typeof onDiagnosticStage === "function"
            ? (stageName, meta = {}) => onDiagnosticStage(stageName, {
                ...meta,
                requestedModel: initialModelId,
                actualModel: ep.apiModel,
                apiModel: ep.apiModel,
                apiEndpoint: ep.apiEndpoint,
                initialModel: initialModelId,
                attemptedModels: [...triedModels],
                fallbackReason: modelSwitchReason,
                cooldownModels: Object.keys(getGeminiModelCooldowns(apiKey)),
                modelSelectionMode: resolved.mode,
                modelSwitchReason,
                compatibilityLevel: currentCompatibilityLevel,
                discoveryStatus,
                queueStatus: stageName === "API_RETRY_WAITING" ? "RETRY_WAIT" : "ACTIVE",
                pacingMs: effectivePacingMs ?? meta?.pacingMs ?? null
              })
            : undefined,
          signal: effectiveSignal,
          retryOptions: effectiveRetryOptions
        });

        requestAttemptHistory.push(
          ...(Array.isArray(result.attemptHistory)
            ? result.attemptHistory.map((attempt) => ({ ...attempt, modelId: ep.apiModel }))
            : [])
        );
        return {
          ...result,
          attemptHistory: [...requestAttemptHistory],
          attemptCount: requestAttemptHistory.length,
          retryCount: Math.max(0, requestAttemptHistory.length - triedModels.length),
          modelElapsedMs: Date.now() - modelStartedAt,
          totalElapsedMs: Date.now() - requestStartedAt,
          initialModel: initialModelId,
          attemptedModels: [...triedModels],
          fallbackReason: modelSwitchReason,
          apiModel: ep.apiModel,
          apiEndpoint: ep.apiEndpoint,
          requestedModel: initialModelId,
          actualModel: ep.apiModel,
          modelSelectionMode: resolved.mode,
          modelSwitchReason,
          compatibilityLevel: "verified",
          discoveryStatus,
          requestBytes: payload.requestBytes,
          requestChars: payload.requestChars
        };
      } catch (err) {
        if (Array.isArray(err?.attemptHistory)) {
          requestAttemptHistory.push(...err.attemptHistory.map((attempt) => ({ ...attempt, modelId: ep.apiModel })));
        }
        if (err && typeof err === "object") {
          if (err.pacingMs == null && effectivePacingMs != null) {
            err.pacingMs = effectivePacingMs;
          }
          if (!err.queueStatus) {
            err.queueStatus = err.isCancelled ? "CANCELLED" : "FAILED";
          }
          err.requestedModel = initialModelId;
          err.actualModel = ep.apiModel;
          err.modelSelectionMode = resolved.mode;
          err.modelSwitchReason = modelSwitchReason;
          err.compatibilityLevel = currentCompatibilityLevel;
          err.discoveryStatus = discoveryStatus;
          err.attemptHistory = [...requestAttemptHistory];
          err.attemptCount = requestAttemptHistory.length;
          err.retryCount = Math.max(0, requestAttemptHistory.length - triedModels.length);
        }

        const isTimeout = err?.code === "AI_REQUEST_TIMEOUT";
        const isTransientServerFailure = [502, 503, 504].includes(Number(err?.httpStatus));
        if (isTimeout || isTransientServerFailure) {
          recordGeminiModelTransientFailure(apiKey, ep.apiModel, {
            reason: isTimeout ? "timeout" : `http_${err.httpStatus}`
          });
        }

        if (err?.httpStatus === 429 && err?.retryAfterSeconds > 0) {
          setApiKeyCooldown(apiKey, {
            retryAfterSeconds: err.retryAfterSeconds,
            category: err.rateLimitCategory || "rate_limit_per_minute",
            reason: err.googleMessage || ""
          });
        }

        if (err?.isModelCompatibilityError) {
          recordGeminiModelCompatibility(apiKey, ep.apiModel, "incompatible", {
            reason: err.googleMessage || err.message,
            httpStatus: err.httpStatus,
            scope: classifyCompatibilityScope(err),
            googleStatus: err.googleStatus,
            googleReason: err.googleReason,
            googleFields: err.googleFields,
            googleMessage: err.googleMessage
          });
        }

        const fallbackEligible = Boolean(
          err?.isModelCompatibilityError ||
          err?.code === "MODEL_NOT_FOUND" ||
          isTimeout ||
          isTransientServerFailure
        );
        const canAutoFallback =
          allowAutoModelFallback !== false &&
          resolved.mode === "auto" &&
          triedModels.length < MAX_AUTO_MODEL_CANDIDATES &&
          fallbackEligible &&
          !err?.isCancelled &&
          !err?.isApiKeyError &&
          !err?.isQuotaExhausted &&
          !err?.isTemporaryRateLimit &&
          err?.httpStatus !== 429 &&
          err?.code !== "NETWORK_ERROR";

        let alternativesExhausted = false;
        if (canAutoFallback) {
          if (
            (err?.httpStatus === 404 || err?.code === "MODEL_NOT_FOUND") &&
            !discoveryRefreshAttempted &&
            hasPersistentCatalogStorage() &&
            discoveryOptions?.autoDiscover !== false
          ) {
            discoveryRefreshAttempted = true;
            try {
              const refreshed = await discoverGeminiModels({
                apiKey,
                forceRefresh: true,
                signal: effectiveSignal,
                timeoutMs: discoveryOptions?.timeoutMs
              });
              if (refreshed?.models) {
                catalog = refreshed;
                discoveryStatus = "REFRESHED";
              }
            } catch (refreshErr) {
              if (
                refreshErr?.isCancelled ||
                refreshErr?.isApiKeyError ||
                refreshErr?.httpStatus === 429 ||
                refreshErr?.isQuotaExhausted
              ) {
                throw refreshErr;
              }
            }
          }

          if (catalog?.models?.length) {
            const candidates = getAlternativeModelCandidates({
              apiKey,
              excludeModelIds: [...triedModels, ...excludeModelIds],
              catalog,
              requiresJsonSchema: false,
              requiredInputTokens,
              requiredOutputTokens
            });
            if (candidates.length > 0) {
              const nextCandidate = candidates[0];
              const reason = isTimeout
                ? "timeout"
                : isTransientServerFailure
                  ? `http_${err.httpStatus}`
                  : (err?.httpStatus === 404 || err?.code === "MODEL_NOT_FOUND")
                    ? "model_not_found"
                    : "compatibility";
              fallbackReasons.push(`Fallback ${reason}: ${currentModelId} -> ${nextCandidate.id}`);
              modelSwitchReason = fallbackReasons.join("; ");
              currentModelId = nextCandidate.id;
              currentSupportsJsonMode = nextCandidate.supportsJsonMode !== false;
              currentCompatibilityLevel = nextCandidate.compatibilityLevel || "estimated";
              continue;
            }
            alternativesExhausted = true;
          } else {
            alternativesExhausted = true;
          }
          if (!catalog?.models?.length) alternativesExhausted = true;
        }
        if (fallbackEligible && resolved.mode === "auto" && (triedModels.length >= MAX_AUTO_MODEL_CANDIDATES || alternativesExhausted)) {
          err.allCandidatesFailed = true;
        }
        if (err && typeof err === "object") {
          err.initialModel = initialModelId;
          err.attemptedModels = [...triedModels];
          err.fallbackReason = modelSwitchReason;
          err.totalElapsedMs = Date.now() - requestStartedAt;
          err.cooldownModels = Object.keys(getGeminiModelCooldowns(apiKey));
        }
        throw err;
      }
    }
  };

  const execution = useQueue !== false
    ? await sharedAiRequestQueue.enqueue({
        signal,
        scopeId: queueScope,
        pacingMs: queueOptions?.pacingMs,
        onQueueUpdate: (stageName, meta = {}) => {
          if (typeof onDiagnosticStage === "function") {
            onDiagnosticStage(stageName, {
              ...meta,
              requestedModel: initialModelId,
              actualModel: initialModelId,
              apiModel: initialEp.apiModel,
              apiEndpoint: initialEp.apiEndpoint,
              modelSelectionMode: resolved.mode,
              compatibilityLevel: resolved.compatibilityLevel || "estimated",
              discoveryStatus,
              requestBytes: initialMeta.requestBytes,
              requestChars: initialMeta.requestChars
            });
          }
        },
        task: ({ signal: queuedSignal, pacingMs }) => executeSingleQueuedCall(queuedSignal, pacingMs)
      })
    : await executeSingleQueuedCall(signal, null);

  const {
    response,
    responseText,
    elapsedMs,
    totalElapsedMs,
    attemptCount,
    retryCount,
    attemptHistory,
    apiModel,
    apiEndpoint,
    requestedModel,
    actualModel,
    modelSelectionMode,
    modelSwitchReason,
    compatibilityLevel,
    requestBytes,
    requestChars,
    initialModel,
    attemptedModels,
    fallbackReason,
    modelElapsedMs
  } = execution;

  if (typeof onDiagnosticStage === "function") {
    onDiagnosticStage("RESPONSE_PARSING", {
      requestedModel,
      actualModel,
      apiModel,
      apiEndpoint,
      modelSelectionMode,
      modelSwitchReason,
      initialModel,
      attemptedModels,
      fallbackReason,
      modelElapsedMs,
      compatibilityLevel,
      discoveryStatus,
      totalElapsedMs
    });
  }

  function createInvalidAiResponseError(message) {
    const err = createGeminiInvalidResponseError(message, {
      httpStatus: response.status,
      feature: "Laporan AI",
      apiModel,
      apiEndpoint,
      requestBytes,
      requestChars,
      elapsedMs,
      totalElapsedMs,
      attemptCount,
      retryCount,
      attemptHistory
    });
    err.requestedModel = requestedModel;
    err.actualModel = actualModel;
    err.modelSelectionMode = modelSelectionMode;
    err.modelSwitchReason = modelSwitchReason;
    err.initialModel = initialModel;
    err.attemptedModels = attemptedModels;
    err.fallbackReason = fallbackReason;
    err.modelElapsedMs = modelElapsedMs;
    return err;
  }

  let data;
  try {
    data = JSON.parse(responseText);
  } catch {
    throw createInvalidAiResponseError("Format respons HTTP Gemini bukan JSON yang valid");
  }
  const rawText = data?.candidates?.[0]?.content?.parts?.find((part) => !part.thought && typeof part.text === "string")?.text;

  if (!rawText) {
    throw createInvalidAiResponseError("Respon kosong diterima dari model AI");
  }

  let parsed;
  try {
    let cleaned = rawText.trim();
    if (cleaned.startsWith("```json")) {
      cleaned = cleaned.replace(/^```json\s*/, "").replace(/\s*```$/, "");
    } else if (cleaned.startsWith("```")) {
      cleaned = cleaned.replace(/^```\s*/, "").replace(/\s*```$/, "");
    }
    parsed = JSON.parse(cleaned);
  } catch {
    throw createInvalidAiResponseError("Draf laporan Gemini bukan JSON yang valid.");
  }

  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw createInvalidAiResponseError("Format respon AI tidak valid: bukan plain object JSON");
  }

  const selectedSections = reportContext.selectedSections || {};
  const isLearningActive = selectedSections.learning !== false;
  const isGrowthActive = selectedSections.growth !== false;

  const strengthsText = !isLearningActive ? "" : (typeof parsed.strengths === "string"
    ? parsed.strengths.trim()
    : (typeof parsed.summary === "string" ? parsed.summary.trim() : ""));

  const developingText = !isLearningActive ? "" : (typeof parsed.developing === "string"
    ? parsed.developing.trim()
    : (typeof parsed.understanding === "string" ? parsed.understanding.trim() : ""));

  const teacherActionText = !isLearningActive ? "" : (typeof parsed.teacherAction === "string"
    ? parsed.teacherAction.trim()
    : (typeof parsed.followUp === "string" ? parsed.followUp.trim() : ""));

  const parentSupportText = !isLearningActive ? "" : (typeof parsed.parentSupport === "string"
    ? parsed.parentSupport.trim()
    : (typeof parsed.homeActivity === "string" ? parsed.homeActivity.trim() : ""));

  const growthText = isGrowthActive
    ? (typeof parsed.growth === "string" ? parsed.growth.trim() : "")
    : "";

  const nutritionAdviceText = isGrowthActive
    ? (typeof parsed.nutritionAdvice === "string" ? parsed.nutritionAdvice.trim() : "")
    : "";

  const teacherNoteText = typeof parsed.teacherNote === "string"
    ? parsed.teacherNote.trim()
    : (typeof parsed.attitude === "string" ? parsed.attitude.trim() : "");

  if (isLearningActive) {
    if (!strengthsText) {
      throw createInvalidAiResponseError("AI response missing strengths (Anak saya sudah bisa apa)");
    }
    if (!developingText) {
      throw createInvalidAiResponseError("AI response missing developing section (Apa yang masih berkembang)");
    }
    if (!teacherActionText) {
      throw createInvalidAiResponseError("AI response missing teacherAction (Apa yang akan dilakukan guru berikutnya)");
    }
    if (!parentSupportText) {
      throw createInvalidAiResponseError("AI response missing parentSupport (Apa yang bisa dilakukan orang tua)");
    }
  }

  if (isGrowthActive) {
    if (!growthText) {
      throw createInvalidAiResponseError("AI response missing growth section");
    }
  }

  recordGeminiModelSuccess(actualModel, apiKey, modelElapsedMs);

  const output = {
    strengths: strengthsText,
    developing: developingText,
    teacherAction: teacherActionText,
    parentSupport: parentSupportText,
    growth: growthText,
    nutritionAdvice: nutritionAdviceText,
    teacherNote: teacherNoteText,

    // Backward compatibility aliases
    summary: strengthsText,
    homeActivity: parentSupportText,
    followUp: teacherActionText,
    understanding: developingText,
    attitude: teacherNoteText,
    learning: []
  };

  Object.defineProperty(output, "_aiMetadata", {
    value: {
      model: actualModel,
      requestedModel,
      selectionMode: modelSelectionMode,
      modelSwitchReason,
      compatibilityLevel: compatibilityLevel || "verified",
      discoveryStatus,
      apiEndpoint,
      initialModel,
      attemptedModels,
      fallbackReason,
      modelElapsedMs,
      totalElapsedMs,
      attemptCount,
      retryCount,
      attemptHistory,
      cooldownModels: Object.keys(getGeminiModelCooldowns(apiKey))
    },
    enumerable: false,
    configurable: true
  });

  return output;
}
