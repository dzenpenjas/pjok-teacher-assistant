import { GoogleGenAI, Type, ThinkingLevel } from "@google/genai";

export const GEMINI_MODEL = "gemini-4-hydrogen";
export const GEMINI_ENDPOINTS = {
  status: "/api/gemini/status",
  report: "/api/gemini/report",
  rubric: "/api/gemini/rubric"
};

const SERVER_AI_TIMEOUT_MS = 58000;

export function getServerGeminiApiKey() {
  const key = process.env.GEMINI_API_KEY;
  return typeof key === "string" && key.trim() ? key.trim() : "";
}

export function createGeminiClient({ apiKey = getServerGeminiApiKey() } = {}) {
  if (!apiKey || !String(apiKey).trim()) {
    return null;
  }
  return new GoogleGenAI({
    apiKey: String(apiKey).trim(),
    httpOptions: {
      headers: {
        "User-Agent": "aistudio-build"
      },
      timeout: SERVER_AI_TIMEOUT_MS
    }
  });
}

export function sanitizeServerErrorMessage(rawMsg, secretToRedact = "") {
  if (!rawMsg || typeof rawMsg !== "string") return "-";
  let str = rawMsg;

  if (secretToRedact && typeof secretToRedact === "string" && secretToRedact.trim()) {
    str = str.split(secretToRedact.trim()).join("[REDACTED_API_KEY]");
  }

  str = str.replace(/AIza[0-9A-Za-z_-]{35}/g, "[REDACTED_API_KEY]");
  str = str.replace(/\bAQ\.[0-9A-Za-z_-]{8,}/g, "[REDACTED_API_KEY]");
  str = str.replace(/key=[^&\s"'`]+/gi, "key=[REDACTED]");
  str = str.replace(/x-goog-api-key\s*:\s*[^,\s"'`]+/gi, "x-goog-api-key: [REDACTED]");
  str = str.replace(/Bearer\s+[A-Za-z0-9._-]+/gi, "Bearer [REDACTED]");
  str = str.replace(/authorization\s*:\s*[^,\s"'`]+/gi, "authorization: [REDACTED]");

  if (str.includes('"contents"') || str.includes('"parts"') || str.includes('"text"')) {
    str = str.replace(/\{[\s\S]*"contents"[\s\S]*\}/g, "[PAYLOAD_REDACTED]");
  }

  if (/<(!DOCTYPE|html|body|script)[\s\S]*>/i.test(str)) {
    str = "[RAW_HTML_RESPONSE_FILTERED]";
  }

  if (str.trim().startsWith("{") && str.trim().endsWith("}")) {
    try {
      const parsed = JSON.parse(str);
      if (parsed?.error?.message) {
        str = parsed.error.message;
      } else {
        str = "[FILTERED_RAW_RESPONSE]";
      }
    } catch {
      str = "[FILTERED_RAW_RESPONSE]";
    }
  }

  str = str.trim();
  if (str.length > 180) {
    str = str.slice(0, 180) + "...";
  }

  return str || "-";
}

function tryParseEmbeddedJson(value) {
  if (!value || typeof value !== "string") return null;
  const trimmed = value.trim();
  if (trimmed.startsWith("{") && trimmed.endsWith("}")) {
    try {
      return JSON.parse(trimmed);
    } catch {
      return null;
    }
  }
  const firstBrace = trimmed.indexOf("{");
  const lastBrace = trimmed.lastIndexOf("}");
  if (firstBrace !== -1 && lastBrace > firstBrace) {
    try {
      return JSON.parse(trimmed.slice(firstBrace, lastBrace + 1));
    } catch {
      return null;
    }
  }
  return null;
}

export function extractGeminiErrorDetails(err, { secretToRedact = "", apiEndpoint = GEMINI_ENDPOINTS.report } = {}) {
  const embedded = tryParseEmbeddedJson(err?.message);
  const errorPayload = err?.error && typeof err.error === "object"
    ? err.error
    : (embedded?.error && typeof embedded.error === "object" ? embedded.error : null);

  let httpStatus = Number(err?.status ?? err?.statusCode ?? err?.httpStatus ?? errorPayload?.code);
  if (!Number.isInteger(httpStatus) || httpStatus < 400 || httpStatus > 599) {
    if (err?.name === "AbortError" || /timed out|timeout/i.test(err?.message || "")) {
      httpStatus = 504;
    } else {
      httpStatus = 500;
    }
  }

  const details = Array.isArray(errorPayload?.details)
    ? errorPayload.details
    : (Array.isArray(err?.details) ? err.details : []);

  const reason = details.find(
    (detail) => detail?.["@type"] === "type.googleapis.com/google.rpc.ErrorInfo"
  )?.reason;
  const googleReason = typeof reason === "string" && /^[A-Z0-9_]{1,80}$/.test(reason) ? reason : null;

  const googleFields = details
    .filter((detail) => detail?.["@type"] === "type.googleapis.com/google.rpc.BadRequest")
    .flatMap((detail) => (Array.isArray(detail.fieldViolations) ? detail.fieldViolations : []))
    .map((violation) => violation?.field)
    .filter((field) => typeof field === "string" && /^[A-Za-z][A-Za-z0-9_.\[\]]{0,119}$/.test(field))
    .slice(0, 10);

  const rawStatus = errorPayload?.status ?? err?.googleStatus;
  const googleStatus = typeof rawStatus === "string" && /^[A-Z_]{1,80}$/.test(rawStatus) ? rawStatus : null;

  const rawMessage = errorPayload?.message || err?.message || "";
  const googleMessage = rawMessage
    ? sanitizeServerErrorMessage(String(rawMessage), secretToRedact)
    : null;

  const safeFallback = httpStatus === 400
    ? "Request contains an invalid argument."
    : `HTTP ${httpStatus} response`;
  const safeDetail = googleMessage && googleMessage !== "-"
    ? `${googleStatus ? `[${googleStatus}] ` : ""}${googleMessage}`
    : safeFallback;

  const combinedText = `${rawMessage} ${googleReason || ""} ${googleStatus || ""}`;
  let code = "AI_REQUEST_ERROR";
  let isApiKeyError = false;
  let message = `API error (${httpStatus}): ${safeDetail}`;

  if (err?.code === "AI_REQUEST_TIMEOUT" || httpStatus === 504) {
    code = "AI_REQUEST_TIMEOUT";
    message = "AI request timed out on server";
  } else if (
    httpStatus === 401 ||
    httpStatus === 403 ||
    googleReason === "API_KEY_INVALID" ||
    /API_KEY_INVALID|API key not valid|INVALID_API_KEY|PERMISSION_DENIED/i.test(combinedText)
  ) {
    isApiKeyError = true;
    code = "AUTH_ERROR";
  } else if (httpStatus === 404) {
    code = "MODEL_NOT_FOUND";
    message = `Model Gemini tidak tersedia untuk konfigurasi server ini. API error (404): ${safeDetail}`;
  } else if (httpStatus === 400) {
    if (googleStatus === "INVALID_ARGUMENT" || /INVALID_ARGUMENT/i.test(combinedText)) {
      code = "INVALID_ARGUMENT";
    } else {
      code = "HTTP_400_ERROR";
    }
  } else if (httpStatus === 429) {
    code = "RATE_LIMIT_EXCEEDED";
  } else if (httpStatus >= 500) {
    code = "AI_SERVER_ERROR";
  }

  // Nginx intercepts 403, 502, 503, and 504 with HTML pages (forbidden.html / warmup.html),
  // which causes client fetch().json() to fail with "Unexpected token '<', <!doctype...".
  // Preserve semantic httpStatus inside JSON while sending a safe non-intercepted wire status.
  const wireStatus = toSafeWireHttpStatus(httpStatus);

  return {
    httpStatus: wireStatus,
    error: {
      code,
      message,
      httpStatus,
      isApiKeyError,
      googleStatus: googleStatus || (httpStatus === 404 ? "NOT_FOUND" : null),
      googleMessage,
      googleReason,
      googleFields,
      apiModel: GEMINI_MODEL,
      apiEndpoint
    }
  };
}

export function toSafeWireHttpStatus(semanticStatus) {
  if (semanticStatus === 403) return 401;
  if (semanticStatus === 502 || semanticStatus === 503 || semanticStatus === 504) return 500;
  return semanticStatus;
}

async function generateWithTransientRetry(ai, params, delayMs = 600) {
  try {
    return await ai.models.generateContent(params);
  } catch (err) {
    const status = Number(err?.status ?? err?.statusCode ?? err?.httpStatus);
    if (status === 503) {
      await new Promise((resolve) => setTimeout(resolve, delayMs));
      return await ai.models.generateContent(params);
    }
    throw err;
  }
}

export function buildStudentReportPrompt(reportContext) {
  return `Anda adalah sintesis pakar asesmen PJOK (Pendidikan Jasmani, Olahraga, dan Kesehatan) Sekolah Dasar (SD).
Tugas Anda: Menganalisis bukti asesmen (evidence-based assessment synthesizer) dan menyusun narasi laporan perkembangan siswa yang ramah, objektif, bermakna, dan mudah dipahami orang tua dengan pola komunikasi:
KEKUATAN → YANG MASIH BERKEMBANG → TINDAKAN

Data ReportContext siswa:
${JSON.stringify(reportContext, null, 2)}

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
  "growth": "Interpretasi objektif pertumbuhan fisik & rujukan WHO 2007 dengan bahasa ramah tanpa jargon BMI (30-50 kata, atau \\"\\" jika selectedSections.growth === false)",
  "nutritionAdvice": "Kebiasaan sehat yang bisa dibangun keluarga (aktivitas fisik rutin, pola makan teratur) (20-45 kata, atau \\"\\" jika selectedSections.growth === false)",
  "teacherNote": "Informasi pelengkap autentik dari catatan guru yang belum terwakili (20-35 kata), atau \\"\\" jika sudah terwakili/tidak ada"
}

KEMBALIKAN HANYA JSON MURNI TANPA TEKS LAINNYA.`;
}

export function buildRubricPrompt({
  gradeLevel,
  phase,
  material,
  purpose,
  assessmentType,
  question,
  rubricScale
}) {
  const scale = Number(rubricScale) || 5;
  const typeGuidance = {
    oral: "Nilai kualitas pemahaman/jawaban lisan siswa.",
    written: "Nilai kualitas pemahaman dan jawaban tertulis siswa.",
    practice: "Nilai kualitas pelaksanaan teknik gerakan, koordinasi, dan keterampilan fisik siswa.",
    observation: "Nilai perilaku, kerja sama, sportivitas, dan kinerja yang dapat diamati secara langsung."
  };
  const specificTypeGuidance = typeGuidance[assessmentType] || typeGuidance.practice;

  return `Anda adalah asisten ahli penyusunan asesmen PJOK (Pendidikan Jasmani, Olahraga, dan Kesehatan) untuk Sekolah Dasar (SD).
Tugas Anda adalah membuat rubrik penilaian bertingkat untuk satu butir pertanyaan/instrumen asesmen.

Informasi Asesmen:
- Tingkat Kelas: Kelas ${gradeLevel || "-"} (${phase || "Fase tidak diketahui"})
- Materi Pembelajaran: ${material}
- Tujuan Asesmen: ${purpose || "-"}
- Bentuk Asesmen: ${assessmentType || "practice"} (${specificTypeGuidance})
- Butir Pertanyaan / Instrumen: "${question}"
- Jumlah Skala Rubrik: ${scale} level (dari Level 1 hingga Level ${scale})

Aturan Pembuatan Rubrik:
1. Deskripsi rubrik harus spesifik terhadap pertanyaan instrumen yang diajukan.
2. Sesuai dengan perkembangan gerak dan kognitif siswa tingkat ${gradeLevel || "-"} (${phase || "SD"}).
3. Sesuai dengan materi "${material}" dan bentuk asesmen "${assessmentType || "practice"}".
4. Kriteria penilaian harus observable (dapat diamati secara nyata di lapangan/kelas).
5. Memiliki progresi yang jelas dan terukur dari Level 1 (belum menguasai/sangat dasar) sampai Level ${scale} (sangat mahir/sempurna).
6. Gunakan bahasa Indonesia yang sederhana, jelas, dan baku untuk guru PJOK.
7. Jangan sekadar menulis kata sifat generik seperti "kurang/cukup/baik/sangat baik", tetapi berikan deskripsi indikator perilaku/gerak yang spesifik.
8. Jangan mengubah pertanyaan dan jangan menambah kompetensi yang tidak ditanyakan.
9. Kembalikan TEPAT ${scale} level penilaian, berurutan dari level 1 hingga level ${scale}.

KEMBALIKAN HANYA JSON MURNI DENGAN FORMAT BERIKUT (tanpa markdown atau teks lainnya):
{
  "rubricLevels": [
    {
      "level": 1,
      "label": "Level 1",
      "desc": "deskripsi indikator level 1"
    }
  ]
}`;
}

export function cleanJsonFence(rawText) {
  let cleaned = String(rawText || "").trim();
  if (cleaned.startsWith("```json")) {
    cleaned = cleaned.replace(/^```json\s*/, "").replace(/\s*```$/, "");
  } else if (cleaned.startsWith("```")) {
    cleaned = cleaned.replace(/^```\s*/, "").replace(/\s*```$/, "");
  }
  return cleaned;
}

export function validateAndNormalizeReportResponse(rawText, reportContext) {
  function createInvalidAiResponseError(message) {
    const err = new Error(message);
    err.code = "INVALID_AI_RESPONSE";
    err.httpStatus = 422;
    return err;
  }

  if (!rawText || typeof rawText !== "string") {
    throw createInvalidAiResponseError("Respon kosong diterima dari model AI");
  }

  let parsed;
  try {
    parsed = JSON.parse(cleanJsonFence(rawText));
  } catch (parseErr) {
    throw createInvalidAiResponseError(`Gagal memproses format respon AI: ${parseErr.message}`);
  }

  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw createInvalidAiResponseError("Format respon AI tidak valid: bukan plain object JSON");
  }

  const selectedSections = reportContext?.selectedSections || {};
  const isLearningActive = selectedSections.learning !== false;
  const isGrowthActive = selectedSections.growth !== false;

  const strengthsText = !isLearningActive
    ? ""
    : (typeof parsed.strengths === "string"
        ? parsed.strengths.trim()
        : (typeof parsed.summary === "string" ? parsed.summary.trim() : ""));

  const developingText = !isLearningActive
    ? ""
    : (typeof parsed.developing === "string"
        ? parsed.developing.trim()
        : (typeof parsed.understanding === "string" ? parsed.understanding.trim() : ""));

  const teacherActionText = !isLearningActive
    ? ""
    : (typeof parsed.teacherAction === "string"
        ? parsed.teacherAction.trim()
        : (typeof parsed.followUp === "string" ? parsed.followUp.trim() : ""));

  const parentSupportText = !isLearningActive
    ? ""
    : (typeof parsed.parentSupport === "string"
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

  return {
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
}

export function validateAndNormalizeRubricResponse(rawText, scale) {
  function createInvalidRubricError(message) {
    const err = new Error(message);
    err.code = "INVALID_AI_RESPONSE";
    err.httpStatus = 422;
    return err;
  }

  if (!rawText || typeof rawText !== "string") {
    throw createInvalidRubricError("Empty response received from AI model");
  }

  let parsed;
  try {
    parsed = JSON.parse(cleanJsonFence(rawText));
  } catch (parseErr) {
    throw createInvalidRubricError(`Failed to parse AI response as JSON: ${parseErr.message}`);
  }

  if (!parsed || !Array.isArray(parsed.rubricLevels)) {
    throw createInvalidRubricError("Invalid response format: rubricLevels array missing");
  }

  if (parsed.rubricLevels.length !== scale) {
    throw createInvalidRubricError(`Invalid rubricLevels count: expected ${scale}, got ${parsed.rubricLevels.length}`);
  }

  const validatedLevels = [];
  for (let i = 0; i < scale; i++) {
    const expectedLevel = i + 1;
    const item = parsed.rubricLevels[i];
    if (!item) {
      throw createInvalidRubricError(`Missing level ${expectedLevel} in AI response`);
    }
    const levelNum = Number(item.level);
    if (levelNum !== expectedLevel) {
      throw createInvalidRubricError(
        `Invalid rubric level order: expected ${expectedLevel}, got ${item.level}`
      );
    }
    const label =
      typeof item.label === "string" && item.label.trim()
        ? item.label.trim()
        : `Level ${expectedLevel}`;
    const desc = typeof item.desc === "string" ? item.desc.trim() : "";
    if (!desc) {
      throw createInvalidRubricError(`Empty description for level ${expectedLevel}`);
    }
    validatedLevels.push({
      level: levelNum,
      label,
      desc
    });
  }

  return validatedLevels;
}

const REPORT_RESPONSE_SCHEMA = {
  type: Type.OBJECT,
  properties: {
    strengths: { type: Type.STRING },
    developing: { type: Type.STRING },
    teacherAction: { type: Type.STRING },
    parentSupport: { type: Type.STRING },
    growth: { type: Type.STRING },
    nutritionAdvice: { type: Type.STRING },
    teacherNote: { type: Type.STRING }
  },
  required: [
    "strengths",
    "developing",
    "teacherAction",
    "parentSupport",
    "growth",
    "nutritionAdvice",
    "teacherNote"
  ]
};

const RUBRIC_RESPONSE_SCHEMA = {
  type: Type.OBJECT,
  properties: {
    rubricLevels: {
      type: Type.ARRAY,
      items: {
        type: Type.OBJECT,
        properties: {
          level: { type: Type.INTEGER },
          label: { type: Type.STRING },
          desc: { type: Type.STRING }
        },
        required: ["level", "label", "desc"]
      }
    }
  },
  required: ["rubricLevels"]
};

export function registerGeminiRoutes(app, options = {}) {
  const resolveApiKey = typeof options.getApiKey === "function"
    ? options.getApiKey
    : getServerGeminiApiKey;
  const resolveClient = typeof options.createClient === "function"
    ? options.createClient
    : createGeminiClient;

  app.get(GEMINI_ENDPOINTS.status, (_req, res) => {
    const apiKey = resolveApiKey();
    res.setHeader("Cache-Control", "no-store");
    res.json({
      configured: Boolean(apiKey && String(apiKey).trim()),
      model: GEMINI_MODEL
    });
  });

  app.post(GEMINI_ENDPOINTS.report, async (req, res) => {
    const reportContext = req.body?.reportContext;
    if (!reportContext || typeof reportContext !== "object" || Array.isArray(reportContext)) {
      return res.status(400).json({
        error: {
          code: "INVALID_ARGUMENT",
          message: "Invalid reportContext provided",
          httpStatus: 400,
          apiModel: GEMINI_MODEL,
          apiEndpoint: GEMINI_ENDPOINTS.report
        }
      });
    }

    const apiKey = resolveApiKey();
    if (!apiKey || !String(apiKey).trim()) {
      return res.status(500).json({
        error: {
          code: "AI_NOT_CONFIGURED",
          message: "Layanan AI belum dikonfigurasi pada server.",
          httpStatus: 503,
          isApiKeyError: false,
          apiModel: GEMINI_MODEL,
          apiEndpoint: GEMINI_ENDPOINTS.report
        }
      });
    }

    try {
      const ai = resolveClient({ apiKey });
      const promptText = buildStudentReportPrompt(reportContext);
      const response = await generateWithTransientRetry(ai, {
        model: GEMINI_MODEL,
        contents: promptText,
        config: {
          thinkingConfig: { thinkingLevel: ThinkingLevel.LOW },
          responseMimeType: "application/json",
          responseSchema: REPORT_RESPONSE_SCHEMA
        }
      });

      const draft = validateAndNormalizeReportResponse(response?.text, reportContext);
      return res.status(200).json({
        draft,
        meta: {
          apiModel: GEMINI_MODEL,
          apiEndpoint: GEMINI_ENDPOINTS.report
        }
      });
    } catch (err) {
      if (err?.code === "INVALID_AI_RESPONSE") {
        return res.status(422).json({
          error: {
            code: "INVALID_AI_RESPONSE",
            message: err.message,
            httpStatus: 422,
            apiModel: GEMINI_MODEL,
            apiEndpoint: GEMINI_ENDPOINTS.report
          }
        });
      }

      const mapped = extractGeminiErrorDetails(err, {
        secretToRedact: apiKey,
        apiEndpoint: GEMINI_ENDPOINTS.report
      });
      return res.status(mapped.httpStatus).json({ error: mapped.error });
    }
  });

  app.post(GEMINI_ENDPOINTS.rubric, async (req, res) => {
    const body = req.body;
    if (!body || typeof body !== "object" || Array.isArray(body)) {
      return res.status(400).json({
        error: {
          code: "INVALID_ARGUMENT",
          message: "Invalid rubric request payload",
          httpStatus: 400,
          apiModel: GEMINI_MODEL,
          apiEndpoint: GEMINI_ENDPOINTS.rubric
        }
      });
    }

    const material = typeof body.material === "string" ? body.material.trim() : "";
    const question = typeof body.question === "string" ? body.question.trim() : "";
    const scale = body.rubricScale === undefined || body.rubricScale === null
      ? 5
      : Number(body.rubricScale);

    if (!material || !question || !Number.isInteger(scale) || scale < 3 || scale > 5) {
      return res.status(400).json({
        error: {
          code: "INVALID_ARGUMENT",
          message: "Materi, pertanyaan, dan skala rubrik (3-5) harus valid.",
          httpStatus: 400,
          apiModel: GEMINI_MODEL,
          apiEndpoint: GEMINI_ENDPOINTS.rubric
        }
      });
    }

    const apiKey = resolveApiKey();
    if (!apiKey || !String(apiKey).trim()) {
      return res.status(500).json({
        error: {
          code: "AI_NOT_CONFIGURED",
          message: "Layanan AI belum dikonfigurasi pada server.",
          httpStatus: 503,
          isApiKeyError: false,
          apiModel: GEMINI_MODEL,
          apiEndpoint: GEMINI_ENDPOINTS.rubric
        }
      });
    }

    try {
      const ai = resolveClient({ apiKey });
      const promptText = buildRubricPrompt({
        gradeLevel: body.gradeLevel,
        phase: body.phase,
        material,
        purpose: body.purpose,
        assessmentType: body.assessmentType,
        question,
        rubricScale: scale
      });
      const response = await generateWithTransientRetry(ai, {
        model: GEMINI_MODEL,
        contents: promptText,
        config: {
          thinkingConfig: { thinkingLevel: ThinkingLevel.LOW },
          responseMimeType: "application/json",
          responseSchema: RUBRIC_RESPONSE_SCHEMA
        }
      });

      const rubricLevels = validateAndNormalizeRubricResponse(response?.text, scale);
      return res.status(200).json({
        rubricLevels,
        meta: {
          apiModel: GEMINI_MODEL,
          apiEndpoint: GEMINI_ENDPOINTS.rubric
        }
      });
    } catch (err) {
      if (err?.code === "INVALID_AI_RESPONSE") {
        return res.status(422).json({
          error: {
            code: "INVALID_AI_RESPONSE",
            message: err.message,
            httpStatus: 422,
            apiModel: GEMINI_MODEL,
            apiEndpoint: GEMINI_ENDPOINTS.rubric
          }
        });
      }

      const mapped = extractGeminiErrorDetails(err, {
        secretToRedact: apiKey,
        apiEndpoint: GEMINI_ENDPOINTS.rubric
      });
      return res.status(mapped.httpStatus).json({ error: mapped.error });
    }
  });
}
