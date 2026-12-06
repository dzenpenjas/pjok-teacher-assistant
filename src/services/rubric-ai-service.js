const RUBRIC_API_ENDPOINT = "/api/gemini/rubric";

export async function generateRubricWithAI({
  gradeLevel,
  phase,
  material,
  purpose,
  assessmentType,
  question,
  rubricScale
} = {}) {
  const scale = Number(rubricScale) || 5;

  let response;
  try {
    response = await fetch(RUBRIC_API_ENDPOINT, {
      method: "POST",
      headers: {
        "Content-Type": "application/json"
      },
      body: JSON.stringify({
        gradeLevel,
        phase,
        material,
        purpose,
        assessmentType,
        question,
        rubricScale: scale
      })
    });
  } catch (networkErr) {
    throw new Error(`Network error: ${networkErr.message}`);
  }

  if (!response.ok) {
    const errorBody = await response.text().catch(() => "");
    let parsedError = null;
    try {
      parsedError = JSON.parse(errorBody);
    } catch {
      parsedError = null;
    }

    const serverErr = parsedError?.error && typeof parsedError.error === "object"
      ? parsedError.error
      : null;

    const message = serverErr?.message || errorBody || `HTTP ${response.status}`;
    const effectiveStatus = Number.isInteger(Number(serverErr?.httpStatus))
      ? Number(serverErr.httpStatus)
      : response.status;
    const error = new Error(message);
    error.httpStatus = effectiveStatus;
    if (serverErr?.code) {
      error.code = serverErr.code;
    }
    if (
      serverErr?.isApiKeyError ||
      effectiveStatus === 401 ||
      effectiveStatus === 403 ||
      /API_KEY_INVALID|API key not valid|INVALID_API_KEY/i.test(errorBody)
    ) {
      error.isApiKeyError = true;
    }
    throw error;
  }

  let data;
  const rawResponseText = await response.text().catch(() => "");
  if (
    rawResponseText.trim().startsWith("<") ||
    /text\/html/i.test(response.headers?.get?.("content-type") || "")
  ) {
    const isAuthHtml = /Cookie check|__cookie_check|403 Forbidden/i.test(rawResponseText);
    throw new Error(
      isAuthHtml
        ? "Sesi halaman perlu dimuat ulang sebelum menghubungi layanan AI. Muat ulang halaman lalu coba kembali."
        : "Server aplikasi sedang memulai ulang atau sementara tidak tersedia. Tunggu sebentar lalu coba kembali."
    );
  }

  try {
    data = JSON.parse(rawResponseText);
  } catch (parseErr) {
    throw new Error(`Failed to parse AI response as JSON: ${parseErr.message}`);
  }

  const levels = data?.rubricLevels;
  if (!Array.isArray(levels)) {
    throw new Error("Invalid response format: rubricLevels array missing");
  }

  if (levels.length !== scale) {
    throw new Error(`Invalid rubricLevels count: expected ${scale}, got ${levels.length}`);
  }

  const validatedLevels = [];
  for (let i = 0; i < scale; i++) {
    const expectedLevel = i + 1;
    const item = levels[i];
    if (!item) {
      throw new Error(`Missing level ${expectedLevel} in AI response`);
    }
    const levelNum = Number(item.level);
    if (levelNum !== expectedLevel) {
      throw new Error(
        `Invalid rubric level order: expected ${expectedLevel}, got ${item.level}`
      );
    }
    const label =
      typeof item.label === "string" && item.label.trim()
        ? item.label.trim()
        : `Level ${expectedLevel}`;
    const desc = typeof item.desc === "string" ? item.desc.trim() : "";
    if (!desc) {
      throw new Error(`Empty description for level ${expectedLevel}`);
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
