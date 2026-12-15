import type { LoginSelectors, RootLoginConfig } from "./root-config.ts";
import type { LoginPath, PortalOrigin, RuleCheck } from "./rules.ts";
import { RedactedPassword, ruleRefusal, ruleValue } from "./rules.ts";

const passwordEnvVar = "COMPASS_LOGIN_PASSWORD";

export type LoginCredentials = {
  readonly portalOrigin: PortalOrigin;
  readonly loginPath: LoginPath;
  readonly username: string;
  readonly password: RedactedPassword;
  readonly selectors: LoginSelectors;
};

export type CredentialLoader = (
  config: RootLoginConfig,
) => Promise<RuleCheck<LoginCredentials>>;

export function credentialLoader(
  environment: Readonly<Record<string, string | undefined>>,
): CredentialLoader {
  return (config): Promise<RuleCheck<LoginCredentials>> => {
    const rawPassword = new Map(Object.entries(environment)).get(
      passwordEnvVar,
    );
    if (rawPassword === undefined || rawPassword.length === 0) {
      return Promise.resolve(
        ruleRefusal(
          `Portal password is missing from ${passwordEnvVar}; invoke via credentials exec.`,
        ),
      );
    }
    const parsedPassword = RedactedPassword.parse(rawPassword);
    if (!parsedPassword.ok) return Promise.resolve(parsedPassword);
    return Promise.resolve(
      ruleValue({
        portalOrigin: config.portalOrigin,
        loginPath: config.loginPath,
        username: config.username,
        password: parsedPassword.value,
        selectors: config.selectors,
      }),
    );
  };
}
