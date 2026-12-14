import {
  HttpErrorResponse,
  HttpEvent,
  HttpHandler,
  HttpHandlerFn,
  HttpInterceptor,
  HttpInterceptorFn,
  HttpRequest,
  HttpResponse
} from '@angular/common/http';
import { Injectable, inject } from '@angular/core';
import { Observable, tap } from 'rxjs';
import { API_OBSERVER_ORIGIN, ApiObserverScope } from './api-observer.context';
import { ApiObserverService } from './api-observer.service';

function runObserver<T>(
  req: HttpRequest<unknown>,
  next: (r: HttpRequest<unknown>) => Observable<HttpEvent<T>>,
  observer: ApiObserverService
): Observable<HttpEvent<T>> {
  if (!observer.isEnabled() || observer.isManagerTelemetryUrl(req.url)) {
    return next(req);
  }

  const headerName = observer.getCorrelationHeaderName();
  const requestId = req.headers.get('X-LSM-Request-Id')
    || req.headers.get('X-Correlation-Id')
    || req.headers.get(headerName)
    || observer.createRequestId();
  const explicitOrigin = req.context.get(API_OBSERVER_ORIGIN);
  const scopedOrigin = ApiObserverScope.getCurrent();
  const origin = observer.captureOrigin(explicitOrigin, scopedOrigin);
  const startPerf = typeof performance !== 'undefined' ? performance.now() : Date.now();
  const timestampMs = Date.now();

  const tracedReq = req.headers.has(headerName)
    ? req
    : req.clone({ setHeaders: { [headerName]: requestId } });

  let statusCode: number | null = null;
  let networkError = false;
  let errorMessage: string | null = null;
  let reported = false;

  const emit = () => {
    if (reported) return;
    reported = true;
    const endPerf = typeof performance !== 'undefined' ? performance.now() : Date.now();
    observer.sendTelemetry({
      type: 'frontend',
      requestId,
      timestampMs,
      method: req.method,
      url: req.urlWithParams,
      statusCode,
      networkError,
      errorMessage,
      durationMs: Math.max(0, Math.round((endPerf - startPerf) * 100) / 100),
      origin
    });
  };

  return next(tracedReq).pipe(
    tap({
      next: event => {
        if (event instanceof HttpResponse) {
          statusCode = event.status;
          emit();
        }
      },
      error: err => {
        if (err instanceof HttpErrorResponse) {
          statusCode = err.status;
          networkError = err.status === 0;
          errorMessage = err.message || null;
        } else {
          networkError = true;
          errorMessage = err?.message ? String(err.message) : 'Request failed';
        }
        emit();
      }
    })
  );
}

/**
 * Functional HttpInterceptor (Angular 15-21 standalone providers):
 *   provideHttpClient(withInterceptors([apiObserverInterceptor]))
 */
export const apiObserverInterceptor: HttpInterceptorFn = (
  req: HttpRequest<unknown>,
  next: HttpHandlerFn
): Observable<HttpEvent<unknown>> => {
  const observer = inject(ApiObserverService);
  return runObserver(req, next, observer);
};

/**
 * Class-based HttpInterceptor (for NgModule HTTP_INTERCEPTORS providers).
 */
@Injectable()
export class ApiObserverInterceptor implements HttpInterceptor {
  private readonly observer = inject(ApiObserverService);

  intercept(req: HttpRequest<unknown>, next: HttpHandler): Observable<HttpEvent<unknown>> {
    return runObserver(req, r => next.handle(r), this.observer);
  }
}
