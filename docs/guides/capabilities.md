# Install and update agents and skills

A *source* is a folder with agents, skills, commands, rules, hooks, workflows or contexts. ECC and Superpowers are sources. You can also make your own.

## Install

```sh
uas capability install ecc ~/code/ECC
uas capability install superpowers ~/code/superpowers
uas capability install mine ~/code/my-skills
```

`ecc` and any name of your own use the ECC folder layout (`agents/`, `skills/`, `commands/`, `rules/`, `hooks/`, `workflows/`, `contexts/`). `superpowers` uses every `SKILL.md` in the folder.

UAS copies the folder to `~/.uas/capabilities/`. A change in your folder has no effect until you update.

Then use them: `uas run "…" --skill superpowers:writing-plans`, `uas run "…" --agent ecc:code-reviewer`.

If `ecc.root` is set in `~/.uas/config.json`, UAS uses that folder and not the installed `ecc`. Hooks run only for `ecc`, and only with `ecc.hooks: true`.

## Update

```sh
uas capability update ecc            # reads the same folder again
uas capability rollback ecc          # back to the version before
uas capability list
uas capability check                 # tests everything, shows what is missing
```

Before UAS uses the new version, it loads and tests each part of it. UAS keeps the old version if:

- something that worked before does not work now,
- another source needs something that the new version does not have,
- the new version needs a newer UAS.

Add `--force` to install it anyway. A part that fails the security scan stays blocked, also with `--force`.

UAS checks the installed files each time it loads them. If somebody changed them, UAS goes back to the version before. If there is none, UAS uses nothing from that source.

## Skills that need other skills

UAS loads needed skills together with the skill that you ask for. It finds them in:

- the header of a file: `skills: a, b` and `agent: x` (Claude Code), or `requires: a, other-source:b`,
- a line in the text such as `REQUIRED SUB-SKILL: Use superpowers:test-driven-development`.

Needed skills may add 40,000 characters to one prompt. UAS tells you which needed skill is missing, blocked or too long.

## Trust only signed sources

Put the public keys of the publishers you trust in `~/.uas/config.json`:

```json
"capabilities": { "trustedKeys": ["-----BEGIN PUBLIC KEY-----\n…\n-----END PUBLIC KEY-----\n"] }
```

From then on, each source and each plugin must have a good signature. If not, it goes to *quarantine*: UAS keeps it, but does not use it. This is also true for sources that you installed before.

If you read the files and trust them, approve them:

```sh
uas capability approve ecc              # an installed source
uas capability approve ~/code/ECC       # a folder: ecc.root or a plugin
```

The approval is for exactly these files. If one file changes, UAS asks again.

Without keys, UAS accepts unsigned sources, because you chose the folder. A source with a signature that does not match its files always goes to quarantine.

## Start your own

```sh
uas new source my-skills       # a folder with one example skill and a LICENSE
uas new plugin my-plugin       # a plugin: one example hook (index.mjs) and one skill
uas schema config > uas-config.schema.json   # also: plugin, agent, workflow
```

`uas new` never writes over a folder that exists. The JSON Schemas come from the checks UAS itself uses: point your editor at one to get completion and errors while you write `config.json` or `uas-plugin.json`.

## Publish a signed source

```sh
uas capability keygen --out ~/keys      # one time; keep capability.key secret
uas capability sign ~/code/my-skills --version 1.2.0 --key ~/keys/capability.key
```

This writes `uas-signature.json` in the folder. Sign again after each change. Add `--min-uas 0.2.0` if the source needs that UAS version or newer. Give your users `capability.pub`.

## Limits

- The security scan looks for known bad patterns. It does not prove that a text is safe. Read what you install.
- A signature shows who made the files. It does not show that they are good.
- A running UAS server uses a new version after a restart.
