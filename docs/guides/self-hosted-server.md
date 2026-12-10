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

## One model server per org (GPU isolation)

Tenant limits (`vramMb`, `memoryMb`) count the size of each loaded model. First UAS uses the size you declare. After each call, UAS asks Ollama (`/api/ps`) how big the model really is. If the real size is bigger, UAS uses it from then on. If the org is then over its limit, UAS refuses the model and unloads it.

UAS does not split the GPU itself. Other engines give no size reading, so only the declared size counts there. For orgs that must not share a GPU, give each org its own engine on its own GPU.

1. Start one Ollama per GPU, each on its own port and model folder:

   ```sh
   nvidia-smi -L    # GPU UUIDs; they are more stable than 0/1
   CUDA_VISIBLE_DEVICES=GPU-<uuid-a> OLLAMA_HOST=127.0.0.1:11434 OLLAMA_MODELS=/srv/ollama/acme   ollama serve
   CUDA_VISIBLE_DEVICES=GPU-<uuid-b> OLLAMA_HOST=127.0.0.1:11435 OLLAMA_MODELS=/srv/ollama/globex ollama serve
   ```

2. As the server operator, register each org's model with its engine (`endpoint` is the OpenAI-compatible base URL):

   ```sh
   printf 'authorization: Bearer %s\n' "$UAS_API_KEY" | curl -sS -H @- -H 'content-type: application/json' \
     -d '{"name":"qwen3:14b","vramMb":12000,"endpoint":"http://127.0.0.1:11435/v1"}' \
     http://127.0.0.1:8787/api/v1/admin/tenants/<globex-org-id>/models
   ```

   The key goes in through stdin, so it is not in the process list.

Only the server operator can set `endpoint`. An org admin who sends it gets 403: a model URL from an org admin could reach hosts inside your network. A model without `endpoint` uses the shared model server.

For hard isolation on one GPU, NVIDIA MIG splits data-center GPUs (A100, H100, and later). Consumer cards such as the RTX 3090 do not have MIG, so use one card per org.

## SAML sign-in through an OIDC broker

UAS speaks OIDC. If a company gives you only SAML, put a broker between them and UAS. This example uses Keycloak.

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

This setup was checked end to end with Keycloak 26.8.2: OIDC roles from groups, and SAML through the broker with the IdP signature checked (`tests/e2e/sso-keycloak.mjs`). Workers were checked across a restart (`tests/e2e/workers-restart.mjs`) and from a second machine, a Docker container (`tests/e2e/workers-docker.mjs`). The real-size check on tenant models was run against a real Ollama (`tests/e2e/tenancy-ollama.mjs`).
