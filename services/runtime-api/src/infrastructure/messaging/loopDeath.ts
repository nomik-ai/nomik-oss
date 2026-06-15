// 🟡 INFRASTRUCTURE LAYER — runtime-api binding of the shared loop-death handler.
//
// The reusable factory lives in @nomik/platform/observability/loopDeath. This module just binds
// the service tag so the ERROR log line carries `service: 'runtime-api'`. Other services do the
// same one-line bind under their own infrastructure.

import { createLoopDeathHandler } from '@nomik/platform';

export const onLoopDeath = createLoopDeathHandler('runtime-api');
