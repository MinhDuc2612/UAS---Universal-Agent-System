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

How UAS reads the real size:

| Engine | Reading |
| --- | --- |
| Ollama | Per model, from `/api/ps`. |
| Another engine on this machine (vLLM, llama.cpp, LM Studio) | RAM (`ps`) and NVIDIA VRAM (`nvidia-smi`) of the engine's processes. One reading per model per minute. It covers the whole engine, so UAS uses it only while one org has models there. |
| Another engine on another machine, or in a container | No reading. The declared size counts. |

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
- UAS starts `ollama serve` for each org with `CUDA_VISIBLE_DEVICES` set to its GPUs only. It starts an engine again after a crash, and stops all of them when the server stops. Starts and crashes are in the audit log (`tenant.engine.*`).
- All models of that org run on its engine. Download them there: `OLLAMA_HOST=127.0.0.1:11435 ollama pull <model>`.
- Two orgs on one GPU or one port are a config error.
- Another engine: set `command` and `args`, for example `"command": "vllm", "args": ["serve", "<model>", "--port", "8001"]` with `"port": 8001`. Use `env` for more variables (`HF_HOME`). The engine does not get the server's own environment, so the server's secrets stay out of it.
- The engine program must be on the same machine as UAS. The UAS Docker image has no engine: there, run one engine container per org and use `endpoint` (below).

**Also limit the shared engine.** An Ollama that you started yourself sees every GPU. Start it with `CUDA_VISIBLE_DEVICES` set to the cards that no org owns (`-1` = no GPU), or stop it.

An engine that UAS does not start (a container, another machine): as the server operator, register the model with its `endpoint` (the OpenAI-compatible base URL):

```sh
printf 'authorization: Bearer %s\n' "$UAS_API_KEY" | curl -sS -H @- -H 'content-type: application/json' \
  -d '{"name":"qwen3:14b","vramMb":12000,"endpoint":"http://127.0.0.1:11435/v1"}' \
  http://127.0.0.1:8787/api/v1/admin/tenants/<globex-org-id>/models
```

The key goes in through stdin, so it is not in the process list. Only the server operator can set `endpoint`. An org admin who sends it gets 403: a model URL from an org admin could reach hosts inside your network.

For two orgs on one card, NVIDIA MIG splits data-center GPUs (A100, H100, and later). Consumer cards such as the RTX 3090 do not have MIG, so use one card per org.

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
4. Test: open `https://<uas-server>/auth/saml/login`.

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

6. Test: open `https://<uas-server>/auth/login`. You go to Keycloak, then to the company's SAML sign-in, then back to UAS with the role from `roleMap`.

This setup was checked end to end with Keycloak 26.8.2: OIDC roles from groups, SAML through the broker, and native SAML; a response signed by an unknown key is refused (`tests/e2e/sso-keycloak.mjs`). Workers were checked across a restart (`tests/e2e/workers-restart.mjs`) and from a second machine, a Docker container (`tests/e2e/workers-docker.mjs`). The real-size check on tenant models was run against a real Ollama (`tests/e2e/tenancy-ollama.mjs`). One engine per org (pin, routing, crash, stop) was run with two real Ollama engines on a machine without a GPU (`tests/e2e/tenant-engines-ollama.mjs`). Run that check once on your GPU server: its header shows how to pass two GPU UUIDs.
