import express from "express";
import path from "path";
import { fileURLToPath } from "url";
import { registerGeminiRoutes } from "./server/gemini.js";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

export function createApp(options = {}) {
  const app = express();

  app.use(express.json({ limit: "2mb" }));

  registerGeminiRoutes(app, options.gemini);

  app.all("/api/*", (_req, res) => {
    res.status(404).json({
      error: {
        code: "NOT_FOUND",
        message: "Endpoint API tidak ditemukan."
      }
    });
  });

  // Handle malformed JSON and oversized request bodies cleanly without HTML or stack traces
  app.use((err, req, res, next) => {
    if (err?.type === "entity.parse.failed") {
      return res.status(400).json({
        error: {
          code: "INVALID_JSON",
          message: "Format body JSON tidak valid.",
          httpStatus: 400
        }
      });
    }
    if (err?.type === "entity.too.large") {
      return res.status(413).json({
        error: {
          code: "PAYLOAD_TOO_LARGE",
          message: "Ukuran permintaan melebihi batas server.",
          httpStatus: 413
        }
      });
    }
    return next(err);
  });

  // Serve static assets from root directory
  app.use(
    express.static(__dirname, {
      setHeaders: (res, filePath) => {
        if (filePath.endsWith(".webmanifest")) {
          res.setHeader("Content-Type", "application/manifest+json");
        }
      }
    })
  );

  // Return 404 for missing static/module assets so browsers and SW do not receive HTML
  app.get(["/src/*", "/vendor/*", "/icons/*", "/manifest.webmanifest", "/service-worker.js"], (_req, res) => {
    res.status(404).type("text/plain").send("Asset not found");
  });

  app.get("*", (req, res) => {
    const ext = path.extname(req.path || "");
    if (ext && ext !== ".html") {
      res.status(404).type("text/plain").send("Not found");
      return;
    }
    res.sendFile(path.join(__dirname, "index.html"));
  });

  return app;
}

const isMainModule = process.argv[1] && path.resolve(process.argv[1]) === __filename;
if (isMainModule) {
  const PORT = 3000;
  const app = createApp();
  app.listen(PORT, "0.0.0.0", () => {
    console.log(`Server running on http://0.0.0.0:${PORT}`);
  });
}
