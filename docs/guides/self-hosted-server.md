# Self-hosted server: isolation and SSO

How to run one UAS server (`uas serve --server`) for one or more orgs. Each section covers one limit of the server and what to do about it.

## Who can do what

| Caller | Can do |
| --- | --- |
| Server operator (the bootstrap key, `$UAS_API_KEY`) | Everything, in every org. Only this key can create orgs. |
| Org admin | Users, teams, API keys, audit log, audit report, costs, and tenant models of **their own org**. Other orgs answer 404. |

The kill switch, the org policy, and data retention act on the whole server. With **one** org, its admins can use them. With **two or more** orgs, only the server operator can change them (org admins get 403; they can still read the kill switch state).

Set `UAS_API_KEY` before you start the server. Without it, the key is new on every start.

A high-risk change made by an agent waits on its branch until a second model approves it, or an admin overrides with a reason. On a machine that follows an org policy, the local `uas worktree merge <id> --override <reason>` does not count as an admin override. An org admin merges it through the server: `POST /api/v1/admin/worktrees/<id>/merge` with `{"override": "<reason>"}`.

## Worker queue and restarts

Tasks sent to `/api/v1/workers/tasks` are saved in the server database. After a restart:

- Waiting tasks stay in the queue.
- Tasks that were running go back to the queue and run again (at-least-once). Make tasks safe to run twice.
- Workers (`uas worker`) see the restart (HTTP 404/410) and register again by themselves.
- Finished tasks are kept for 7 days.

## One engine per org (GPU isolation)

Tenant limits (`vramMb`, `memoryMb`) count the size of each loaded model. First UAS uses the size you declare. After a call, UAS reads the real size. If the real size is bigger, UAS uses it from then on. If the org is then over its limit, UAS refuses the model and unloads it. If an org is full and asks for another model, its own idle models are unloaded first.

A model leaves the count only when it has really left the engine:

| Engine | How UAS frees the memory |
| --- | --- |
| Ollama, LM Studio, a llama.cpp router (`llama-server --models-dir`) | The engine's own unload call. Then UAS asks the engine until the model is gone. |
| vLLM, `llama-server -m`, and others that cannot unload, started by UAS (`server.engines`) | UAS stops the org's engine. The next call starts it again and waits for it. |
| The same, not started by UAS | UAS cannot free it. The model still counts, so another model of that org may be refused. |

For LM Studio (0.4 or later) and a llama.cpp router:

- Register a model with the exact name from the engine's own list (`lms ls`). LM Studio also answers to other spellings, but UAS refuses them (400) and tells you the right name: with another spelling, nobody can check that the model is gone.
- To stop LM Studio, use `lms daemon down`. `lms server stop` stops only the server: the models stay in memory, and UAS cannot see them any more.

How UAS reads the real size:

| Engine | Reading |
| --- | --- |
| Ollama | Per model, from `/api/ps`. |
| Another engine on this machine (vLLM, llama.cpp, LM Studio) | RAM (`ps`) and NVIDIA VRAM (`nvidia-smi`) of the engine's processes, also when the engine runs in a Docker container with a published port (UAS itself then runs on the host, as a user who may use `docker`). One reading per model per minute. It covers the whole engine: UAS subtracts the models it already knows, and measures one new model at a time. For LM Studio and a llama.cpp router, UAS also subtracts what the program needs with no model loaded (LM Studio: about 1 GB), and skips models that the engine let go by itself. |
| An engine on another machine, or on an AMD GPU | No reading. |

When there is no reading, only a size from the server operator counts. A model that an org admin registered there is refused (403), because nobody can check the number. The operator registers it with its size (see `endpoint` below).

On one shared engine this is accounting, not GPU partitioning. For orgs that must not share a GPU, let UAS run one engine per org. Put this in `~/.uas/config.json` on the server:

```json
{
  "server": {
    "engines": [
      { "orgId": "<acme-org-id>", "gpus": ["GPU-<uuid-a>"], "port": 11435, "modelsDir": "/srv/ollama/acme" },
      { "orgId": "<globex-org-id>", "gpus": ["GPU-<uuid-b>"], "port": 11436, "modelsDir": "/srv/ollama/globex" }
    ]
  }
}
```

- `nvidia-smi -L` gives the GPU UUIDs. A MIG partition (`MIG-<uuid>`) works too. An index (`"0"`) also works, but can change after a hardware change. `[]` means CPU only.
- UAS starts `ollama serve` for each org with `CUDA_VISIBLE_DEVICES` set to its GPUs only. It starts an engine again after a crash. It stops all of them when the server stops, also after `kill -9`. Starts, stops and crashes are in the audit log (`tenant.engine.*`).
- Before a start, UAS checks that the GPU exists and that no other program uses the port. While the engine is down, calls of that org get 503. They never go to another program on that port.
- Every 30 seconds UAS compares the pins with `nvidia-smi`. An engine on a card that is not its own is stopped until you fix the config and restart the server. Another program on an org's card is reported once. Both are in the audit log (`tenant.engine.gpu`).
- All models of that org run on its engine. Download them there: `OLLAMA_HOST=127.0.0.1:11435 ollama pull <model>`.
- Two orgs on one GPU or one port are a config error.
- Another engine: set `command` and `args`, for example `"command": "vllm", "args": ["serve", "<model>", "--port", "8001"]` with `"port": 8001`. Use `env` for more variables (`HF_HOME`). The engine gets only `PATH`, `HOME` and `LD_LIBRARY_PATH` from the server's own environment, so the server's secrets stay out of it.
- The engine program must be on the same machine as UAS (Linux or macOS). `docker`, `podman` and `nerdctl` are refused as `command`: the GPU pin does not reach into a container. The UAS Docker image has no engine: there, run one engine container per org (`docker run --gpus device=GPU-<uuid> ...`) and use `endpoint` (below).
- If you put UAS and an engine into one container, start it with `--gpus all --pid=host`. Without `--pid=host` UAS cannot see which process uses which GPU; it says so in its log. The image also needs the `ps` command.

**Also limit the shared engine.** An Ollama that you started yourself sees every GPU. Start it with `CUDA_VISIBLE_DEVICES` set to the cards that no org owns (`-1` = no GPU), or stop it.

An engine that UAS does not start (a container, another machine): as the server operator, register the model with its `endpoint` (the OpenAI-compatible base URL):

```sh
printf 'authorization: Bearer %s\n' "$UAS_API_KEY" | curl -sS -H @- -H 'content-type: application/json' \
  -d '{"name":"qwen3:14b","vramMb":12000,"endpoint":"http://127.0.0.1:11435/v1"}' \
  http://127.0.0.1:8787/api/v1/admin/tenants/<globex-org-id>/models
```

`vramMb` and `memoryMb` (RAM) are the sizes that count until UAS can read the real ones. The key goes in through stdin, so it is not in the process list. Only the server operator can set `endpoint`. An org admin who sends it gets 403: a model URL from an org admin could reach hosts inside your network.

The check for your GPU server (one command, see the header of `tests/e2e/tenant-engines-ollama.mjs`) proves the pin on the real cards: each engine on its own card, and an engine on a wrong card is stopped.

For two orgs on one card, NVIDIA MIG splits data-center GPUs (A100, H100, and later). Consumer cards such as the RTX 3090 do not have MIG, so use one card per org.

## Company sign-in in the dashboard

With `saml` or `oidc` in the config (next two sections), people open `https://<uas-server>/` and press **Sign in with your company account**. A failed sign-in comes back to the same page with the reason; the details are in the audit log (`login`, `failed`). **Sign out** (top right) ends the login on the server too. A login ends by itself after 12 hours.

## SAML sign-in

UAS is the SAML service provider. No broker is needed.

1. In the UAS server config (`~/.uas/config.json`):

   ```json
   {
     "server": {
       "orgId": "<org that new SSO users join>",
       "saml": {
         "entryPoint": "<the company's Single Sign-On Service URL (HTTP-Redirect)>",
         "idpCert": "<the company's signing certificate, PEM or base64>",
         "idpIssuer": "<the company's entity ID>",
         "issuer": "https://<uas-server>/auth/saml/metadata",
         "callbackUrl": "https://<uas-server>/auth/saml/acs",
         "roleAttribute": "groups",
         "roleMap": { "uas-admins": "admin", "engineers": "developer" },
         "defaultRole": "viewer"
       }
     }
   }
   ```

2. Start the server. Give the company `https://<uas-server>/auth/saml/metadata`, or these values: entity ID = `issuer`, ACS URL = `callbackUrl`, binding = HTTP-POST.
3. Ask the company for: a signed response **and** a signed assertion, a NameID that stays the same (persistent, email, or username; not transient), and the user's groups in the `roleAttribute` attribute.
4. Test: open `https://<uas-server>/` and press the sign-in button.

- Some companies sign only one of the two (Entra ID signs only the assertion by default). Then set `"wantAuthnResponseSigned": false`. At least one signature is always needed.
- For a certificate change, put both certificates in `idpCert` as a list.
- UAS refuses a response that it did not ask for, that is used twice, or that comes back in another browser. So start at the UAS address, not at a tile in the company's portal.
- The server must be reached over https. The sign-in cookie needs it.

## OIDC sign-in, and SAML through a broker

UAS also speaks OIDC. With many companies, one broker can be easier than one SAML setup in UAS: the broker speaks SAML to each company and OIDC to UAS. This example uses Keycloak. For plain OIDC, only steps 1, 4, 5 and 6 are needed.

1. In Keycloak, create a realm (for example `uas`).
2. **Identity Providers → Add provider → SAML v2.0.** Import the company's IdP metadata (or enter the Single Sign-On Service URL). Give the company this SP data: entity ID `https://<keycloak>/realms/uas`, ACS URL `https://<keycloak>/realms/uas/broker/<alias>/endpoint`.
3. On that provider, **Mappers → Add mapper → Attribute Importer**: SAML attribute with the user's groups (ask the company for its name) → user attribute `uasGroups`. On Keycloak 24 and later, declare `uasGroups` in **Realm settings → User profile** first, with **Multivalued** on (a user can be in several groups).
4. **Clients → Create client** (OpenID Connect, confidential). Valid redirect URI: `https://<uas-server>/auth/callback`. Add a **User Attribute** mapper: user attribute `uasGroups`, token claim name `groups`, multivalued on.
5. In the UAS server config:

   ```json
   {
     "server": {
       "orgId": "<org that new SSO users join>",
       "oidc": {
         "issuer": "https://<keycloak>/realms/uas",
         "clientId": "uas",
         "redirectUri": "https://<uas-server>/auth/callback",
         "roleMap": { "uas-admins": "admin", "engineers": "developer" },
         "defaultRole": "viewer"
       }
     }
   }
   ```

   Set the client secret in `$UAS_OIDC_CLIENT_SECRET`, never in the file.

6. Test: open `https://<uas-server>/` and press the sign-in button. You go to Keycloak, then to the company's SAML sign-in, then back to UAS with the role from `roleMap`.

This setup was checked end to end with Keycloak 26.8.2: OIDC roles from groups, SAML through the broker, and native SAML; a response signed by an unknown key is refused (`tests/e2e/sso-keycloak.mjs`). Workers were checked across a restart (`tests/e2e/workers-restart.mjs`) and from a second machine, a Docker container (`tests/e2e/workers-docker.mjs`). The real-size check on tenant models was run against a real Ollama (`tests/e2e/tenancy-ollama.mjs`). One engine per org (pin, routing, unload, crash, stop, `kill -9`) was run with real Ollama engines (`tests/e2e/tenant-engines-ollama.mjs`) and real llama.cpp engines (`tests/e2e/tenant-engines-llamacpp.mjs`) on a machine without a GPU. Unloading and real sizes were run with a real LM Studio on a Mac (the headless `llmster` 0.1.5, `tests/e2e/tenancy-lmstudio.mjs`). The sign-in button and "Sign out" are tested in a real browser (`dashboard/e2e/sign-in.spec.ts`). Not run here: a real NVIDIA GPU.
