# Angular Frontend Attribution Integration (Optional)

These drop-in TypeScript files connect any Angular `HttpClient` application (Angular 15–21, standalone or NgModule) to **Local Service Manager** (`127.0.0.1:4173`) with zero additional npm packages.

## Files Included

- `api-observer.types.ts` — Telemetry & attribution types.
- `api-observer.context.ts` — `API_OBSERVER_ORIGIN` `HttpContextToken`, `withApiOrigin(...)` helper, and `ApiObserverScope`.
- `api-observer.service.ts` — Stack-frame extraction and non-blocking `fetch` sender to `http://127.0.0.1:4173/api/telemetry/frontend`.
- `api-observer.interceptor.ts` — Both functional (`apiObserverInterceptor`) and class-based (`ApiObserverInterceptor`) interceptors.

## Setup (No Existing Services Need to Change)

1. Copy the 4 `.ts` files into your Angular project (for example `src/app/dev/api-observer/`).
2. Register the interceptor **only in development** (`!environment.production`):

   **Standalone (`app.config.ts`):**
   ```ts
   import { provideHttpClient, withInterceptors } from '@angular/common/http';
   import { apiObserverInterceptor } from './dev/api-observer/api-observer.interceptor';

   export const appConfig = {
     providers: [
       provideHttpClient(withInterceptors([apiObserverInterceptor]))
     ]
   };
   ```

   **NgModule (`app.module.ts`):**
   ```ts
   import { HTTP_INTERCEPTORS } from '@angular/common/http';
   import { ApiObserverInterceptor } from './dev/api-observer/api-observer.interceptor';

   providers: [
     { provide: HTTP_INTERCEPTORS, useClass: ApiObserverInterceptor, multi: true }
   ]
   ```

3. **Backend CORS header compatibility**:
   By default, the interceptor attaches `X-Correlation-Id` (or reuses an existing `X-LSM-Request-Id` / `X-Correlation-Id` header), which is already allowed by `shared/corsConfig.js`. If you configure `correlationHeader: 'X-LSM-Request-Id'`, include it in `allowedHeaders`:
   ```js
   app.use(cors({
     origin: true,
     allowedHeaders: ['Content-Type', 'Authorization', 'X-Correlation-Id', 'X-LSM-Request-Id']
   }));
   ```

## Component & Source Attribution Modes

An HTTP interceptor alone cannot always identify the Angular component behind an asynchronous `switchMap` or service chain. This integration never guesses:

1. **Explicit `HttpContext` (highest accuracy)**:
   ```ts
   this.http.post('/api/tickets/create', body, {
     context: withApiOrigin({
       component: 'TicketCreateComponent',
       service: 'TicketService',
       functionName: 'createTicket'
     })
   });
   ```
2. **Component-scoped wrapper (`ApiObserverScope.runInOrigin`)** without changing existing service signatures:
   ```ts
   ApiObserverScope.runInOrigin(
     { component: 'DashboardComponent' },
     () => this.ticketService.loadSummary()
   );
   ```
3. **Synchronous stack inspection + Source Maps**:
   When neither explicit context is provided, the interceptor reads the synchronous call stack and sends the generated JS bundle URL/line/column. Local Service Manager resolves `.map` files from `http://localhost:*` automatically when available, or displays `Unknown` when unavailable.
