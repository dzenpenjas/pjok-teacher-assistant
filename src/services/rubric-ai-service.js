import {
  createGeminiHttpError,
  createGeminiMissingApiKeyError,
  createGeminiTransportError,
  createGeminiInvalidResponseError
} from "./ai-diagnostic-service.js";

const API_MODEL = "gemini-3.8-flash";
const API_ENDPOINT = "v1beta/models/gemini-3.8-flash:generateContent";
const GEMINI_ENDPOINT = `https://generativelanguage.googleapis.com/${API_ENDPOINT}`;

export async function generateRubricWithAI({
  apiKey,
  gradeLevel,
  phase,
  material,
  purpose,
  assessmentType,
  question,
  rubricScale,
  onDiagnosticStage
}) {
  if (!apiKey || !apiKey.trim()) {
    throw createGeminiMissingApiKeyError({
      feature: "Pembuatan Rubrik AI",
      apiModel: API_MODEL,
      apiEndpoint: API_ENDPOINT
    });
  }

  const scale = Number(rubricScale ?? 5);
  if (!Number.isInteger(scale) || scale < 3 || scale > 5) {
    throw new Error("Skala rubrik harus 3, 4, atau 5.");
  }

  const typeGuidance = {
    oral: "Nilai kualitas pemahaman/jawaban lisan siswa.",
    written: "Nilai kualitas pemahaman dan jawaban tertulis siswa.",
    practice: "Nilai kualitas pelaksanaan teknik gerakan, koordinasi, dan keterampilan fisik siswa.",
    observation: "Nilai perilaku, kerja sama, sportivitas, dan kinerja yang dapat diamati secara langsung."
  };

  const specificTypeGuidance = typeGuidance[assessmentType] || typeGuidance.practice;

  const promptText = `Anda adalah asisten ahli penyusunan asesmen PJOK (Pendidikan Jasmani, Olahraga, dan Kesehatan) untuk Sekolah Dasar (SD).
Tugas Anda adalah membuat rubrik penilaian bertingkat untuk satu butir pertanyaan/instrumen asesmen.

Informasi Asesmen:
- Tingkat Kelas: Kelas ${gradeLevel || "-"} (${phase || "Fase tidak diketahui"})
- Materi Pembelajaran: ${material}
- Tujuan Asesmen: ${purpose}
- Bentuk Asesmen: ${assessmentType} (${specificTypeGuidance})
- Butir Pertanyaan / Instrumen: "${question}"
- Jumlah Skala Rubrik: ${scale} level (dari Level 1 hingga Level ${scale})

Aturan Pembuatan Rubrik:
1. Deskripsi rubrik harus spesifik terhadap pertanyaan instrumen yang diajukan.
2. Sesuai dengan perkembangan gerak dan kognitif siswa tingkat ${gradeLevel || "-"} (${phase || "SD"}).
3. Sesuai dengan materi "${material}" dan bentuk asesmen "${assessmentType}".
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

  const endpoint = GEMINI_ENDPOINT;

  const requestBody = {
    contents: [
      {
        role: "user",
        parts: [
          {
            text: promptText
          }
        ]
      }
    ],
    generationConfig: {
      responseMimeType: "application/json",
      responseJsonSchema: {
        type: "object",
        properties: {
          rubricLevels: {
            type: "array",
            items: {
              type: "object",
              properties: {
                level: { type: "integer" },
                label: { type: "string" },
                desc: { type: "string" }
              },
              required: ["level", "label", "desc"]
            }
          }
        },
        required: ["rubricLevels"]
      }
    }
  };

  const controller = new AbortController();
  const timeoutId = setTimeout(() => {
    controller.abort();
  }, 60000);

  const serializedBody = JSON.stringify(requestBody);
  const requestByteLength = typeof TextEncoder !== "undefined"
    ? new TextEncoder().encode(serializedBody).length
    : serializedBody.length;
  const requestCharLength = serializedBody.length;
  const apiModel = API_MODEL;
  const apiEndpoint = API_ENDPOINT;
  const reqStartedAt = Date.now();

  if (typeof onDiagnosticStage === "function") {
    onDiagnosticStage("API_REQUEST_START", {
      requestBytes: requestByteLength,
      requestChars: requestCharLength,
      apiModel,
      apiEndpoint
    });
    onDiagnosticStage("API_WAITING", {
      requestBytes: requestByteLength,
      requestChars: requestCharLength,
      apiModel,
      apiEndpoint
    });
  }

  let response;
  let responseText;
  try {
    response = await fetch(endpoint, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "x-goog-api-key": apiKey.trim()
      },
      body: serializedBody,
      signal: controller.signal
    });
    responseText = await response.text();
  } catch (err) {
    const elapsedMs = Date.now() - reqStartedAt;
    const isAborted = controller.signal.aborted || err?.name === "AbortError" || err?.name === "TimeoutError";
    throw createGeminiTransportError({
      aborted: isAborted,
      feature: "Pembuatan Rubrik AI",
      apiModel,
      apiEndpoint,
      requestBytes: requestByteLength,
      requestChars: requestCharLength,
      elapsedMs
    });
  } finally {
    clearTimeout(timeoutId);
  }

  const elapsedMs = Date.now() - reqStartedAt;

  if (typeof onDiagnosticStage === "function") {
    onDiagnosticStage("API_RESPONSE_RECEIVED", {
      httpStatus: response.status,
      elapsedMs,
      apiModel,
      apiEndpoint,
      requestBytes: requestByteLength,
      requestChars: requestCharLength
    });
  }

  if (!response.ok) {
    throw createGeminiHttpError({
      httpStatus: response.status,
      responseText,
      apiModel,
      apiEndpoint,
      requestBytes: requestByteLength,
      requestChars: requestCharLength,
      apiKey,
      feature: "Pembuatan Rubrik AI",
      elapsedMs
    });
  }

  if (typeof onDiagnosticStage === "function") {
    onDiagnosticStage("RESPONSE_PARSING");
  }

  const invalidResponse = (message) => createGeminiInvalidResponseError(message, {
    httpStatus: response.status,
    feature: "Pembuatan Rubrik AI",
    apiModel,
    apiEndpoint,
    requestBytes: requestByteLength,
    requestChars: requestCharLength,
    elapsedMs
  });

  let data;
  try {
    data = JSON.parse(responseText);
  } catch {
    throw invalidResponse("Format respons HTTP Gemini bukan JSON yang valid.");
  }

  const rawText = data?.candidates?.[0]?.content?.parts?.find(part => !part.thought && typeof part.text === "string")?.text;

  if (!rawText) {
    throw invalidResponse("Empty response received from AI model");
  }

  let parsed;
  try {
    // Sanitize in case of markdown wrapping
    let cleaned = rawText.trim();
    if (cleaned.startsWith("```json")) {
      cleaned = cleaned.replace(/^```json\s*/, "").replace(/\s*```$/, "");
    } else if (cleaned.startsWith("```")) {
      cleaned = cleaned.replace(/^```\s*/, "").replace(/\s*```$/, "");
    }
    parsed = JSON.parse(cleaned);
  } catch {
    throw invalidResponse("Rubrik Gemini bukan JSON yang valid.");
  }

  if (!parsed || !Array.isArray(parsed.rubricLevels)) {
    throw invalidResponse("Invalid response format: rubricLevels array missing");
  }

  if (parsed.rubricLevels.length !== scale) {
    throw invalidResponse(`Invalid rubricLevels count: expected ${scale}, got ${parsed.rubricLevels.length}`);
  }

  const validatedLevels = [];
  for (let i = 0; i < scale; i++) {
    const expectedLevel = i + 1;
    const item = parsed.rubricLevels[i];
    if (!item) {
      throw invalidResponse(`Missing level ${expectedLevel} in AI response`);
    }
    const levelNum = Number(item.level);
    if (levelNum !== expectedLevel) {
      throw invalidResponse(
        `Urutan level rubrik tidak valid pada level ${expectedLevel}.`
      );
    }
    const label =
      typeof item.label === "string" && item.label.trim()
        ? item.label.trim()
        : `Level ${expectedLevel}`;
    const desc =
      typeof item.desc === "string"
        ? item.desc.trim()
        : "";
    if (!desc) {
      throw invalidResponse(`Empty description for level ${expectedLevel}`);
    }
    validatedLevels.push({
      level: levelNum,
      label,
      desc
    });
  }

  return {
    rubricLevels: validatedLevels
  };
}
