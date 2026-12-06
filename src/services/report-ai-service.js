import { sanitizeDiagnosticErrorMessage } from "./ai-diagnostic-service.js";

const REPORT_API_ENDPOINT = "/api/gemini/report";
const REPORT_API_MODEL = "gemini-4-hydrogen";

/**
 * Service for generating student report drafts via the server-side Gemini endpoint.
 * Strictly interprets data from ReportContext without inventing facts.
 */
export async function generateStudentReportWithAI({ reportContext, onDiagnosticStage } = {}) {
  if (!reportContext || typeof reportContext !== "object" || Array.isArray(reportContext)) {
    throw new Error("Invalid reportContext provided");
  }

  const controller = new AbortController();
  const timeoutId = setTimeout(() => {
    controller.abort();
  }, 60000);

  const serializedBody = JSON.stringify({ reportContext });
  const requestByteLength = typeof TextEncoder !== "undefined"
    ? new TextEncoder().encode(serializedBody).length
    : serializedBody.length;
  const requestCharLength = serializedBody.length;
  const apiModel = REPORT_API_MODEL;
  const apiEndpoint = REPORT_API_ENDPOINT;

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
    response = await fetch(REPORT_API_ENDPOINT, {
      method: "POST",
      headers: {
        "Content-Type": "application/json"
      },
      body: serializedBody,
      signal: controller.signal
    });
    responseText = await response.text();
  } catch (networkErr) {
    if (networkErr.name === "AbortError" || controller.signal.aborted) {
      const timeoutError = new Error("AI request timed out after 60 seconds");
      timeoutError.code = "AI_REQUEST_TIMEOUT";
      timeoutError.apiModel = apiModel;
      timeoutError.apiEndpoint = apiEndpoint;
      timeoutError.requestBytes = requestByteLength;
      timeoutError.requestChars = requestCharLength;
      throw timeoutError;
    }
    const netErr = new Error("Koneksi ke Gemini gagal.");
    netErr.code = "NETWORK_ERROR";
    netErr.apiModel = apiModel;
    netErr.apiEndpoint = apiEndpoint;
    netErr.requestBytes = requestByteLength;
    netErr.requestChars = requestCharLength;
    throw netErr;
  } finally {
    clearTimeout(timeoutId);
  }

  if (typeof onDiagnosticStage === "function") {
    onDiagnosticStage("API_RESPONSE_RECEIVED", {
      httpStatus: response.status,
      apiModel,
      apiEndpoint,
      requestBytes: requestByteLength,
      requestChars: requestCharLength
    });
  }

  if (!response.ok) {
    const errorBody = responseText;
    let parsedError = null;
    try {
      parsedError = JSON.parse(errorBody);
    } catch {
      parsedError = null;
    }

    const serverErr = parsedError?.error && typeof parsedError.error === "object"
      ? parsedError.error
      : null;

    const details = Array.isArray(serverErr?.details) ? serverErr.details : [];
    const reasonFromDetails = details.find(
      (detail) => detail?.["@type"] === "type.googleapis.com/google.rpc.ErrorInfo"
    )?.reason;
    const rawReason = serverErr?.googleReason ?? reasonFromDetails;
    const googleReason = typeof rawReason === "string" && /^[A-Z0-9_]{1,80}$/.test(rawReason)
      ? rawReason
      : null;

    const rawFields = Array.isArray(serverErr?.googleFields)
      ? serverErr.googleFields
      : details
          .filter((detail) => detail?.["@type"] === "type.googleapis.com/google.rpc.BadRequest")
          .flatMap((detail) => (Array.isArray(detail.fieldViolations) ? detail.fieldViolations : []))
          .map((violation) => violation?.field);

    const googleFields = rawFields
      .filter((field) => typeof field === "string" && /^[A-Za-z][A-Za-z0-9_.\[\]]{0,119}$/.test(field))
      .slice(0, 10);

    const rawStatus = serverErr?.googleStatus ?? (typeof serverErr?.status === "string" ? serverErr.status : null);
    const googleStatus = typeof rawStatus === "string" && /^[A-Z_]{1,80}$/.test(rawStatus)
      ? rawStatus
      : null;

    const rawMessage = serverErr?.googleMessage ?? serverErr?.message;
    const googleMessage = typeof rawMessage === "string"
      ? sanitizeDiagnosticErrorMessage(rawMessage)
      : null;

    const effectiveHttpStatus = Number.isInteger(Number(serverErr?.httpStatus))
      ? Number(serverErr.httpStatus)
      : response.status;
    const resolvedModel = serverErr?.apiModel || apiModel;
    const resolvedEndpoint = serverErr?.apiEndpoint || apiEndpoint;
    const safeFallback = effectiveHttpStatus === 400
      ? "Request contains an invalid argument."
      : `HTTP ${effectiveHttpStatus} response`;
    const safeDetail = googleMessage && googleMessage !== "-"
      ? `${googleStatus ? `[${googleStatus}] ` : ""}${googleMessage}`
      : safeFallback;

    if (effectiveHttpStatus === 404 || serverErr?.code === "MODEL_NOT_FOUND") {
      const notFoundErr = new Error(
        serverErr?.message || `Model Gemini tidak tersedia untuk konfigurasi server ini. API error (404): ${safeDetail}`
      );
      notFoundErr.httpStatus = 404;
      notFoundErr.status = 404;
      notFoundErr.code = "MODEL_NOT_FOUND";
      notFoundErr.googleStatus = googleStatus || "NOT_FOUND";
      notFoundErr.googleMessage = googleMessage;
      notFoundErr.googleReason = googleReason;
      notFoundErr.googleFields = googleFields;
      notFoundErr.apiModel = resolvedModel;
      notFoundErr.apiEndpoint = resolvedEndpoint;
      notFoundErr.requestBytes = requestByteLength;
      notFoundErr.requestChars = requestCharLength;
      throw notFoundErr;
    }

    const errorMessage = typeof serverErr?.message === "string" && serverErr.message.trim()
      ? sanitizeDiagnosticErrorMessage(serverErr.message)
      : `API error (${effectiveHttpStatus}): ${safeDetail}`;

    const error = new Error(errorMessage);
    error.httpStatus = effectiveHttpStatus;
    error.status = effectiveHttpStatus;
    error.googleStatus = googleStatus;
    error.googleMessage = googleMessage;
    error.googleReason = googleReason;
    error.googleFields = googleFields;
    error.apiModel = resolvedModel;
    error.apiEndpoint = resolvedEndpoint;
    error.requestBytes = requestByteLength;
    error.requestChars = requestCharLength;

    if (serverErr?.code === "INVALID_AI_RESPONSE") {
      error.code = "INVALID_AI_RESPONSE";
    } else if (serverErr?.code === "AI_NOT_CONFIGURED") {
      error.code = "AI_NOT_CONFIGURED";
      error.isApiKeyError = false;
    } else if (
      serverErr?.isApiKeyError ||
      serverErr?.code === "AUTH_ERROR" ||
      effectiveHttpStatus === 401 ||
      effectiveHttpStatus === 403 ||
      googleReason === "API_KEY_INVALID" ||
      /API_KEY_INVALID|API key not valid|INVALID_API_KEY/i.test(errorBody)
    ) {
      error.isApiKeyError = true;
      error.code = "AUTH_ERROR";
    } else if (effectiveHttpStatus === 400) {
      if (serverErr?.code === "INVALID_ARGUMENT" || googleStatus === "INVALID_ARGUMENT" || /INVALID_ARGUMENT/i.test(errorBody)) {
        error.code = "INVALID_ARGUMENT";
      } else {
        error.code = "HTTP_400_ERROR";
      }
    } else if (effectiveHttpStatus === 429 || serverErr?.code === "RATE_LIMIT_EXCEEDED") {
      error.code = "RATE_LIMIT_EXCEEDED";
    } else if (effectiveHttpStatus === 504 || serverErr?.code === "AI_REQUEST_TIMEOUT") {
      error.code = "AI_REQUEST_TIMEOUT";
    } else if (effectiveHttpStatus >= 500 || serverErr?.code === "AI_SERVER_ERROR") {
      error.code = "AI_SERVER_ERROR";
    } else {
      error.code = serverErr?.code || "AI_REQUEST_ERROR";
    }

    throw error;
  }

  if (typeof onDiagnosticStage === "function") {
    onDiagnosticStage("RESPONSE_PARSING");
  }

  function createInvalidAiResponseError(message) {
    const err = new Error(message);
    err.code = "INVALID_AI_RESPONSE";
    return err;
  }

  let data;
<<<<<<< HEAD
  try {
    data = JSON.parse(responseText);
  } catch {
    throw createInvalidAiResponseError("Format respons HTTP Gemini bukan JSON yang valid");
  }
  const rawText = data?.candidates?.[0]?.content?.parts?.find(part => !part.thought && typeof part.text === "string")?.text;

  if (!rawText) {
    throw createInvalidAiResponseError("Respon kosong diterima dari model AI");
=======
  const rawResponseText = await response.text().catch(() => "");
  const trimmedResponseText = rawResponseText.trim();
  if (
    trimmedResponseText.startsWith("<") ||
    /text\/html/i.test(response.headers?.get?.("content-type") || "")
  ) {
    const isAuthHtml = /Cookie check|__cookie_check|403 Forbidden/i.test(trimmedResponseText);
    const htmlErr = new Error(
      isAuthHtml
        ? "Sesi halaman perlu dimuat ulang sebelum menghubungi layanan AI. Muat ulang halaman lalu coba kembali."
        : "Server aplikasi sedang memulai ulang atau sementara tidak tersedia. Tunggu sebentar lalu coba kembali."
    );
    htmlErr.code = isAuthHtml ? "AUTH_ERROR" : "AI_SERVER_ERROR";
    htmlErr.httpStatus = isAuthHtml ? 401 : 503;
    htmlErr.status = htmlErr.httpStatus;
    htmlErr.isApiKeyError = isAuthHtml;
    htmlErr.apiModel = apiModel;
    htmlErr.apiEndpoint = apiEndpoint;
    htmlErr.requestBytes = requestByteLength;
    htmlErr.requestChars = requestCharLength;
    throw htmlErr;
>>>>>>> 38931209ba16bfdc35282b887508f4687b113bd9
  }

  try {
    data = JSON.parse(rawResponseText);
  } catch (parseErr) {
    throw createInvalidAiResponseError("Draf laporan Gemini bukan JSON yang valid.");
  }

  const parsed = data?.draft;
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw createInvalidAiResponseError("Format respon AI tidak valid: draf laporan tidak ditemukan");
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
