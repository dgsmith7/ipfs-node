import { randomBytes } from "node:crypto";
import { Transform } from "node:stream";
import multer from "multer";
import { PinError } from "./pins.js";

const maxFiles = 1000;

function validPath(path) {
  if (typeof path !== "string" || Buffer.byteLength(path) > 1024 || /^[a-zA-Z]:/.test(path) ||
      /[\\\x00-\x1f\x7f]/.test(path)) return false;
  const parts = path.split("/");
  return parts.length <= 32 && parts.every((part) =>
    part !== "" && part !== "." && part !== ".." && Buffer.byteLength(part) <= 255);
}

export function directoryUpload(uploadDir, maxUploadBytes) {
  const disk = multer.diskStorage({
    destination: uploadDir,
    filename(_req, _file, callback) {
      let filename;
      try {
        filename = randomBytes(16).toString("hex");
      } catch (error) {
        return callback(error);
      }
      callback(null, filename);
    },
  });
  const storage = {
    _handleFile(req, file, callback) {
      const source = file.stream;
      const meter = new Transform({
        transform(chunk, _encoding, done) {
          req.directoryBytes += chunk.length;
          if (req.directoryBytes > maxUploadBytes) {
            return done(new PinError("Directory upload exceeds the allowed size", 413));
          }
          done(null, chunk);
        },
      });
      Object.defineProperty(file, "stream", { configurable: true, value: meter });
      let settled = false;
      disk._handleFile(req, file, (error, info) => {
        settled = true;
        if (!error) return callback(null, info);
        source.unpipe(meter);
        source.resume();
        if (!file.path) return callback(error);
        disk._removeFile(req, file, (cleanupError) => {
          if (cleanupError && cleanupError.code !== "ENOENT") {
            return callback(new AggregateError([error, cleanupError], "Directory upload and cleanup failed"));
          }
          callback(error);
        });
      });
      if (!settled) source.pipe(meter);
    },
    _removeFile(req, file, callback) {
      if (!file.path) return callback(null);
      disk._removeFile(req, file, (error) => callback(error?.code === "ENOENT" ? null : error));
    },
  };
  const upload = multer({
    storage,
    preservePath: true,
    defParamCharset: "utf8",
    limits: { fileSize: maxUploadBytes, files: maxFiles, fields: 1, parts: maxFiles + 1, fieldSize: 1024 },
    fileFilter(req, file, callback) {
      let path;
      try {
        path = decodeURIComponent(file.originalname);
      } catch {
        return callback(new PinError("Invalid directory file path encoding", 400));
      }
      if (!validPath(path)) return callback(new PinError("Invalid directory file path", 400));
      file.originalname = path;
      const parts = path.split("/");
      for (let i = 1; i < parts.length; i++) {
        if (req.directoryPaths.has(parts.slice(0, i).join("/"))) {
          return callback(new PinError("Conflicting directory file paths", 400));
        }
      }
      if (req.directoryPaths.has(path) || req.directoryFolders.has(path)) {
        return callback(new PinError("Duplicate or conflicting directory file paths", 400));
      }
      req.directoryPaths.add(path);
      for (let i = 1; i < parts.length; i++) req.directoryFolders.add(parts.slice(0, i).join("/"));
      callback(null, true);
    },
  }).array("files", maxFiles);

  return (req, res) => {
    req.directoryBytes = 0;
    req.directoryPaths = new Set();
    req.directoryFolders = new Set();
    return new Promise((resolve, reject) => upload(req, res, (error) => {
      if (error?.storageErrors?.length) {
        return reject(new AggregateError([error, ...error.storageErrors], "Directory upload cleanup failed"));
      }
      if (error) return reject(error);
      resolve();
    }));
  };
}
