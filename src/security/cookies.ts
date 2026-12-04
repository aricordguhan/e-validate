// Attributes of the session and CSRF cookies.
// Same origin (CORS_ORIGIN empty): SameSite=Strict. Browser app on another origin (CORS_ORIGIN set) with
// COOKIE_SECURE=true: SameSite=None; Secure, so the browser still sends the cookies on cross-site requests.
// SameSite=None is never used without Secure.
export interface CookieSettings {
  secure: boolean;
  sameSite: 'strict' | 'none';
}

export function cookieSettings(settings: {
  cookieSecure: boolean;
  cookieSameSite?: 'strict' | 'none';
}): CookieSettings {
  const secure = settings.cookieSecure;
  return { secure, sameSite: settings.cookieSameSite === 'none' && secure ? 'none' : 'strict' };
}
