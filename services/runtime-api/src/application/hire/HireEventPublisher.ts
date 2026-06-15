// 🟢 APPLICATION LAYER — HireEventPublisher port.
//
// Implementation lives in infrastructure (NatsHireEventPublisher). Use cases
// call this AFTER a successful repository save so PG state + the event stream
// stay consistent — if save throws, no event fires.

import { HireEvent } from '../../domain/hire/HireEvent';

export interface HireEventPublisher {
  publish(event: HireEvent): Promise<void>;
}
