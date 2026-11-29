import { handlePassService } from '../../src/account/pass-service.ts';
import type { PassServiceEnv } from '../../src/account/pass-config.ts';

export type { PassServiceEnv };

export default {
  fetch(request: Request, env: PassServiceEnv): Promise<Response> {
    return handlePassService(request, env);
  },
};
