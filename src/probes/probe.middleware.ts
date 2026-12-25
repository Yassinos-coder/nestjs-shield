import type { ShieldEngine } from '../shield.engine';
import type { ShieldService } from '../shield.service';
import type { AnyRequest, AnyResponse, ProbeConfig } from '../shield.types';
import { PathUtil } from '../utils/path.util';
import { DEFAULT_PROBE_PATHS } from './probe.constants';

type NextFn = () => void;

export function createProbeMiddleware(service: ShieldService, probes: true | ProbeConfig, engine: ShieldEngine) {
  const patterns = (probes === true ? undefined : probes.paths) ?? DEFAULT_PROBE_PATHS;

  return function probeMiddleware(req: AnyRequest, res: AnyResponse, next: NextFn): void {
    const path = PathUtil.of(req.url);
    if (!PathUtil.matches(path, patterns) || (probes !== true && PathUtil.matches(path, probes.exclude ?? []))) return next();
    if (engine.isSkippedPath(req)) return next();
    const config = engine.effectiveConfig();
    if (config.enabled === false || !config.autoBan) return next();
    const ip = service.resolveIp(req);
    res.on?.('finish', () => {
      if (res.statusCode !== 404 || req.route) return;
      void service.recordViolation(ip, 'probe', config).catch(() => {
        // The response has ended. Storage reports the failure separately.
      });
    });
    next();
  };
}
