/**
 * UAS — LoRA adapters (LMH-008).
 *
 * vLLM loads and unloads a LoRA adapter while it runs, and lists each one
 * under its base model (`parent` in `/v1/models`). So the server is the
 * record of which adapter is on which model, and that record cannot go stale.
 * Start vLLM with `--enable-lora` and `VLLM_ALLOW_RUNTIME_LORA_UPDATING=True`.
 * Ollama (it dropped LoRA) and LM Studio cannot do this; llama.cpp only
 * switches adapters it loaded at start.
 */
import { defaultFetch, type FetchFn } from '../providers/http.js';
import { apiRoot } from '../providers/openai.js';

/** A loaded adapter: call the model `name` to use `model` with it. */
export interface LoraAdapter {
  readonly name: string;
  readonly model: string;
  /** Folder on the server, or a Hugging Face repo id. */
  readonly path: string;
}

export interface VllmLoraOptions {
  /** The server's OpenAI base URL (with or without `/v1`). */
  readonly baseUrl: string;
  readonly fetch?: FetchFn;
}

export class VllmLora {
  private readonly root: string;
  private readonly fetch: FetchFn;

  constructor(options: VllmLoraOptions) {
    this.root = apiRoot(options.baseUrl);
    this.fetch = options.fetch ?? defaultFetch;
  }

  /** The adapters the server has loaded, for one base model or for all. */
  async list(model?: string): Promise<LoraAdapter[]> {
    const res = await this.fetch(`${this.root}/v1/models`);
    if (!res.ok) throw new Error(`${this.root}/v1/models: HTTP ${res.status}`);
    const body = (await res.json()) as { data?: { id?: unknown; root?: unknown; parent?: unknown }[] };
    return (body.data ?? []).flatMap((m) =>
      typeof m.id === 'string' && typeof m.parent === 'string' && (model === undefined || m.parent === model)
        ? [{ name: m.id, model: m.parent, path: typeof m.root === 'string' ? m.root : '' }]
        : []
    );
  }

  /** Load an adapter onto the server's model. */
  attach(name: string, path: string): Promise<void> {
    return this.post('load_lora_adapter', { lora_name: name, lora_path: path });
  }

  detach(name: string): Promise<void> {
    return this.post('unload_lora_adapter', { lora_name: name });
  }

  private async post(op: string, body: Record<string, string>): Promise<void> {
    const res = await this.fetch(`${this.root}/v1/${op}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });
    if (res.ok) return;
    if (res.status === 404) {
      throw new Error(
        `${this.root} has no /v1/${op}. Start vLLM with --enable-lora and VLLM_ALLOW_RUNTIME_LORA_UPDATING=True`
      );
    }
    throw new Error(`${op} failed (HTTP ${res.status}): ${(await res.text()).slice(0, 300)}`);
  }
}
