// 🔴 PRESENTATION — multer multipart parser for avatar upload.
//
// memoryStorage so the buffer reaches the controller in-process; sharp runs
// on the buffer and writes the resized WebP to disk. Disk-based multer would
// give us a temp file we'd just have to read back, slower and racy.
//
// 5MB wire cap is enough for any pre-cropped phone photo; the client crops
// to a 256×256 square before upload anyway, so payloads in practice are
// ~30–80 KB. The cap is the abuse ceiling, not the steady-state size.
//
// We DO NOT use multer's `fileFilter` (MIME-header check) — magic-byte
// sniffing happens in the controller. The header is operator-supplied and
// trivially spoofable; the bytes don't lie.

import multer, { MulterError } from 'multer';
import type { RequestHandler, Request, Response, NextFunction } from 'express';
import { ApiResponse } from '@nomik/platform';
import { v4 as uuidv4 } from 'uuid';

const upload = multer({
  storage: multer.memoryStorage(),
  limits: {
    fileSize: 5 * 1024 * 1024,
    files: 1,
  },
}).single('avatar');

// Wrap multer's single() so its errors land as clean RFC 7807 envelopes
// instead of falling through to the generic 500 handler. LIMIT_FILE_SIZE
// is the case real users hit (10MP phone photos > 5MB) — we want them to
// see "413 too large" not "500 internal error".
export const avatarUpload: RequestHandler = (req: Request, res: Response, next: NextFunction): void => {
  upload(req, res, (err: unknown) => {
    if (!err) return next();
    const requestId = uuidv4();
    if (err instanceof MulterError) {
      if (err.code === 'LIMIT_FILE_SIZE') {
        res.status(413).json(ApiResponse.problemDetails(
          'avatar-too-large',
          'Payload Too Large',
          413,
          'Avatar file exceeds the 5 MB upload limit.',
          req.originalUrl,
          { requestId }
        ));
        return;
      }
      if (err.code === 'LIMIT_FILE_COUNT' || err.code === 'LIMIT_UNEXPECTED_FILE') {
        res.status(422).json(ApiResponse.problemDetails(
          'avatar-bad-form',
          'Bad Form',
          422,
          'Upload exactly one file under the "avatar" field.',
          req.originalUrl,
          { requestId }
        ));
        return;
      }
    }
    next(err);
  });
};
