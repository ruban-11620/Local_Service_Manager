import { HttpContext, HttpContextToken } from '@angular/common/http';
import { Injectable } from '@angular/core';
import { ApiOriginDescriptor } from './api-observer.types';

/**
 * Explicit HttpContext token so callers or service methods can tag requests
 * with their originating component/service without guessing.
 */
export const API_OBSERVER_ORIGIN = new HttpContextToken<ApiOriginDescriptor | null>(() => null);

/**
 * Helper to attach explicit origin metadata to an Angular HttpClient request:
 *   this.http.get('/api/tickets', { context: withApiOrigin({ component: 'TicketListComponent', service: 'TicketService', functionName: 'loadTickets' }) })
 */
export function withApiOrigin(origin: ApiOriginDescriptor, existingContext?: HttpContext): HttpContext {
  const ctx = existingContext ?? new HttpContext();
  return ctx.set(API_OBSERVER_ORIGIN, origin);
}

/**
 * Optional component-scoped tracker. Provide in a component's `providers: [ApiObserverScope]`
 * or call `runInOrigin(...)` around synchronous service invocations so requests triggered
 * inside that synchronous turn inherit explicit component attribution without changing services.
 */
@Injectable()
export class ApiObserverScope {
  private static activeScope: ApiOriginDescriptor | null = null;

  static getCurrent(): ApiOriginDescriptor | null {
    return ApiObserverScope.activeScope;
  }

  static runInOrigin<T>(origin: ApiOriginDescriptor, fn: () => T): T {
    const prev = ApiObserverScope.activeScope;
    ApiObserverScope.activeScope = origin;
    try {
      return fn();
    } finally {
      ApiObserverScope.activeScope = prev;
    }
  }
}
