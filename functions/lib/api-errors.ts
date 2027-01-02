export type ApiLocale = 'es' | 'en';

const MESSAGES = {
  cross_site_request: {
    es: 'La solicitud debe proceder de este sitio.',
    en: 'The request must originate from this site.',
  },
  internal_error: {
    es: 'No se ha podido completar la solicitud.',
    en: 'The request could not be completed.',
  },
  database_unavailable: {
    es: 'La cuenta en la nube todavía no está configurada.',
    en: 'Cloud accounts are not configured yet.',
  },
  rate_limited: {
    es: 'Demasiados intentos. Espera un minuto y vuelve a intentarlo.',
    en: 'Too many attempts. Wait a minute and try again.',
  },
  rate_limit_unavailable: {
    es: 'La protección de autenticación no está disponible.',
    en: 'Authentication rate limiting is unavailable.',
  },
  auth_configuration_unavailable: {
    es: 'La configuración de autenticación no es válida.',
    en: 'Authentication configuration is invalid.',
  },
  auth_environment_unavailable: {
    es: 'La autenticación no está configurada para este entorno.',
    en: 'Authentication is not configured for this environment.',
  },
  not_authenticated: {
    es: 'Inicia sesión con tu passkey para continuar.',
    en: 'Sign in with your passkey to continue.',
  },
  reauthentication_required: {
    es: 'Vuelve a verificar tu passkey para confirmar este cambio.',
    en: 'Verify your passkey again to confirm this change.',
  },
  payload_too_large: {
    es: 'Los datos de entrenamiento superan el límite permitido.',
    en: 'Training data exceeds the allowed limit.',
  },
  invalid_json: {
    es: 'El contenido enviado no es JSON válido.',
    en: 'The request body is not valid JSON.',
  },
  invalid_payload: {
    es: 'El documento o su revisión base no son válidos.',
    en: 'The document or its base revision is invalid.',
  },
  conflict: {
    es: 'Hay una versión más reciente en otro dispositivo.',
    en: 'A newer version exists on another device.',
  },
  save_failed: {
    es: 'No se han podido guardar los datos enviados.',
    en: 'The submitted data could not be saved.',
  },
} as const;

export type ApiErrorCode = keyof typeof MESSAGES;

export const preferredApiLocale = (request?: Request): ApiLocale => {
  const header = request?.headers.get('Accept-Language')?.trim();
  if (!header) return 'es';

  const candidates = header
    .split(',')
    .map((entry, index) => {
      const [rawTag, ...params] = entry.trim().split(';');
      const tag = rawTag?.trim().toLowerCase() ?? '';
      const qParam = params.map((p) => p.trim()).find((p) => p.startsWith('q='));
      const q = qParam ? Number(qParam.slice(2)) : 1;
      return { tag, q: Number.isFinite(q) ? q : 0, index };
    })
    .filter((entry) => entry.tag.length > 0 && entry.q > 0)
    .sort((a, b) => b.q - a.q || a.index - b.index);

  if (candidates.length === 0) return 'es';
  for (const candidate of candidates) {
    if (candidate.tag === 'es' || candidate.tag.startsWith('es-')) return 'es';
    if (candidate.tag === 'en' || candidate.tag.startsWith('en-')) return 'en';
  }
  return 'en';
};

export const apiMessage = (code: ApiErrorCode, request?: Request): string =>
  MESSAGES[code][preferredApiLocale(request)];
