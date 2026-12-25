import type { ObservationLayer, ShieldConfig, ShieldEvent } from '../shield.types';

export class EventUtil {
  static observe(config: ShieldConfig, ip: string, layer: ObservationLayer, reason: string): boolean {
    if (!config.observeOnly) return false;
    if (Array.isArray(config.observeOnly) && !config.observeOnly.includes(layer)) return false;
    EventUtil.emit(config.onEvent, { type: 'observe', at: Date.now(), ip, layer, reason });
    return true;
  }

  static emit(hook: ((event: ShieldEvent) => void) | undefined, event: ShieldEvent): void {
    if (!hook) return;
    try {
      hook(event);
    } catch {
      // the event hook must never break the pipeline
    }
  }
}
