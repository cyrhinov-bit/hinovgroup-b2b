import { app, session } from 'electron';

export class CSPManager {
  static apply(): void {
    const policy = [
      "default-src 'self'",
      "script-src 'self' 'unsafe-inline' 'unsafe-eval'",
      "style-src 'self' 'unsafe-inline'",
      "img-src 'self' data: blob: https:",
      "font-src 'self' data:",
      "connect-src 'self' http://localhost:5173 ws://localhost:5173 https:",
      "media-src 'self' blob: data:",
      "object-src 'none'",
      "frame-src 'none'",
      "base-uri 'self'",
      "form-action 'self'"
    ].join('; ');

    session.defaultSession.webRequest.onHeadersReceived((details, callback) => {
      const responseHeaders = { ...(details.responseHeaders || {}) };
      if (!app.isPackaged || details.url.startsWith('http://localhost:5173')) {
        responseHeaders['Content-Security-Policy'] = [policy];
      } else if (details.url.startsWith('file://')) {
        responseHeaders['Content-Security-Policy'] = [policy];
      }
      callback({ responseHeaders });
    });
  }
}
