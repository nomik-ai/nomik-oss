import type { Request, Response, NextFunction } from 'express';
import { ApiResponse } from './ApiResponse';
import { ERROR_CODES } from './ErrorCodes';
import { isOssEdition } from '../config/edition';

// Defense-in-depth edition gate for cloud-only (ee/) endpoints — billing, SSO,
// seat management. Under EDITION=oss these routes refuse with a coded 403 even
// though the OSS frontend already hides them: the frontend flag is UX, THIS is
// the boundary. Mount it on the commercial router (or per-route).
//
//   router.use('/v1/billing', assertCloudOnly('Billing'), billingRouter)
//
// `feature` names the surface for the operator-facing message. In the cloud
// edition (default) it's a passthrough.
export function assertCloudOnly(feature = 'This feature') {
  return (req: Request, res: Response, next: NextFunction): void => {
    if (isOssEdition()) {
      res
        .status(403)
        .json(
          ApiResponse.forbiddenProblem(
            `${feature} is a Nomik Cloud feature and is not available in the open-source edition.`,
            req.path,
            undefined,
            ERROR_CODES.EDITION_CLOUD_ONLY,
          ),
        );
      return;
    }
    next();
  };
}
