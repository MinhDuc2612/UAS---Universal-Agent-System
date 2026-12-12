import { useState } from 'react';
import { signInUrl, takeSignInError, type SignInMethod } from '../api/client';
import { useT, type MessageKey } from '../i18n';

const NAME: Record<SignInMethod, string> = { saml: 'SAML', oidc: 'OpenID Connect' };

/** Fixed texts only: the reason comes from the address bar, which anyone can write. */
const PROBLEM: Record<string, MessageKey> = {
  expired: 'signIn.expired',
  disabled: 'signIn.disabled',
};

/** Shown in place of the views when the server refuses this tab's key and offers company sign-in (SG-018). */
export function SignIn({ methods }: { methods: readonly SignInMethod[] }) {
  const [problem] = useState(takeSignInError);
  const t = useT();
  return (
    <section className="card sign-in" aria-labelledby="sign-in-title">
      <h1 id="sign-in-title">{t('signIn.title')}</h1>
      {problem !== null && (
        <p className="error" role="alert">
          {t(PROBLEM[problem] ?? 'signIn.failed')}
        </p>
      )}
      <p>{t('signIn.needAccount')}</p>
      {methods.map((m) => (
        <a key={m} className="btn primary" href={signInUrl(m)}>
          {methods.length === 1 ? t('signIn.company') : t('signIn.with', { method: NAME[m] })}
        </a>
      ))}
    </section>
  );
}
