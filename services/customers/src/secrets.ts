import { GoogleAuth } from "google-auth-library";

export interface SecretStore {
  /** The secret's latest value, or undefined when it's missing or this account can't read it. */
  get(name: string): Promise<string | undefined>;
}

/** Secret Manager, as this job's own account. An env var with the secret's name in CAPS_SNAKE overrides (local runs). */
export class SecretManagerStore implements SecretStore {
  private readonly auth = new GoogleAuth({ scopes: ["https://www.googleapis.com/auth/cloud-platform"] });
  private readonly cache = new Map<string, string | undefined>();
  constructor(private readonly projectId: string, private readonly env: NodeJS.ProcessEnv = process.env) {}

  async get(name: string): Promise<string | undefined> {
    const override = this.env[name.toUpperCase().replace(/[^A-Z0-9]/g, "_")]?.trim();
    if (override) return override;
    if (this.cache.has(name)) return this.cache.get(name);
    const client = await this.auth.getClient();
    let value: string | undefined;
    try {
      const res = await client.request<{ payload?: { data?: string } }>({
        url: `https://secretmanager.googleapis.com/v1/projects/${this.projectId}/secrets/${name}/versions/latest:access`,
      });
      const data = res.data.payload?.data;
      value = data ? Buffer.from(data, "base64").toString("utf8").trim() || undefined : undefined;
    } catch (err) {
      const status = (err as { response?: { status?: number } }).response?.status;
      if (status !== 404 && status !== 400 && status !== 403) throw new Error(`Secret Manager error reading ${name}`);
      value = undefined;
    }
    this.cache.set(name, value);
    return value;
  }
}

export class MemorySecrets implements SecretStore {
  constructor(private readonly values: Record<string, string>) {}
  async get(name: string) {
    return this.values[name];
  }
}
