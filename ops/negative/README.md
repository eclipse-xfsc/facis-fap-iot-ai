<!-- SPDX-License-Identifier: Apache-2.0 -->
# Negative test suite

Every invalid request the identity and access integration must refuse (fail
closed), in one catalogue, tested at up to three levels:

- **unit**: each service's own tests with stubbed dependencies (node:test, rego);
- **wiring**: the real ORCE image running a service's flows, with stub
  dependencies, for outages and hangs (`wiring/`);
- **live**: `run.py` plays the case against a deployed environment and writes a
  results table.

## Files

| File | What it is |
|---|---|
| `cases.yaml` | The catalogue: one entry per case, with its class, trust boundary, requirements, the controls allowed to refuse it, and its tests at each level. A case the system does not refuse today carries a `gap` (reason and owner). |
| `check_catalogue.py` | Checks the catalogue in CI: ids, fields, that every unit reference names a declared test (commented-out ones are not), every wiring reference a test named with the case id, every live step exists, and known gaps match todo tests. |
| `closed-gaps.sh` | Fails when a known gap's todo test passes or was skipped, and when its input is not a whole TAP run (wrong file, or a run that broke off). |
| `run.py` | The live runner. |
| `negsuite/` | The runner's code: catalogue, verdicts, report, outages (`outage.py`), and the live steps by area (`areas/guard.py`, `oauth.py`, `exposure.py`, `connector.py`, `network.py`). |
| `mint.js` | Mints SD-JWT VCs the trusted issuer would never issue (expired, not yet valid, for another organisation, without status), signed with its real key through the signer's `/v1/sign`, and credentials of a foreign issuer (`did:jwk`). With `--kb`, presents one with a key binding, as a DSP counterparty does. |
| `targets/test-host.env.example` | The settings of a target. Copy it to `targets/<name>.env` (ignored by git). |
| `tests/` | Tests of the runner and the catalogue check (`unittest`), of `mint.js`, the test wallet's tamper options, the wiring tier's chart reader and `closed-gaps.sh` (`node:test`). |
| `wiring/` | The wiring tier: `run.sh [guard\|connector]` starts the real ORCE image with each service's chart flows and stub dependencies that are down, slow or wrong, and plays the cases (see `wiring/README.md`). |

The test wallet (`services/guard/local/test-wallet.js`) plays the presentations;
its `tamper` options make one part of a presentation wrong on purpose.

## Run it

```sh
pip install -r ops/negative/requirements.txt        # PyYAML
python3 ops/negative/run.py --list                   # the live cases
python3 ops/negative/run.py --target ops/negative/targets/<name>.env --report <dir>
python3 ops/negative/run.py --target ... --only exposure,oauth
python3 ops/negative/run.py --target ... --case NEG-GUARD-025,NEG-GUARD-026
```

The areas (`--only`) are `dsp` (the connector), `exposure`, `guard`, `network` and
`oauth`.

Needs Python 3.10+, Node.js 20+ and, for the cases that read audit events or
reach internal services, kubectl access to the target's cluster (`KUBE_CONTEXT`,
or `KUBE_SSH` to run kubectl on another host over ssh). Without either, those
cases are skipped: the runner never uses whatever kubectl context is current. With kubectl 1.31 or
later the runner reads the logs of every pod of a workload; an older kubectl reads
the one pod it picks. With `KUBE_SSH` each port-forward runs under `sh` on that
host and ends when the runner closes it or ends, also when the runner is killed.
If the ssh connection drops instead, the remote port-forward ends only when the
ssh server notices, which with its default settings can take hours.

The connector cases need a DSP connector deployed for the target (`CONNECTOR_*`)
that trusts the target's participant issuer and asks its own policy engine,
serving the bundle of `infrastructure/opa` (`POLICY_*`): the guard's policy
engine admits only the guard.

**Verdicts.** Every case expects a refusal by one of the controls it names:

| Verdict | Meaning |
|---|---|
| PASS | refused by an expected control |
| FAIL | accepted, or no answer (not fail closed) |
| OTHER CONTROL | refused, but not by a control the case expects: the check it is about did not run |
| KNOWN GAP | a case with a `gap` that is still not refused |
| GAP CLOSED | a case with a `gap` that is refused now: remove its `gap` |
| SKIP | the target cannot play it (a component or a setting is missing) |
| PLANNED | the live step is not written yet |
| ERROR | the runner or the environment failed: no verdict on the system |

The exit status is 1 on FAIL, OTHER CONTROL, GAP CLOSED or ERROR, and when
nothing was played (every selected case skipped or planned); 2 on a catalogue
error, a wrong selection or a target file that cannot be read. A FAIL on a case
with a `gap` (no answer included) is a KNOWN GAP, exit 0: the summary and the
report count the known gaps still open apart from the cases that failed closed.
A run that is stopped still writes the report of the cases it played, marked as
interrupted.

The unit and wiring tiers are strict in the same way: a known gap is a `todo`
test named with the case id, and `closed-gaps.sh` (run by CI and by
`wiring/run.sh`) fails when one passes, or when one was skipped. Rego has no todo
tests: a known gap's policy test asserts today's answer under a `# known gap NEG-...:`
comment right above it, so `opa test` fails when the gap closes and the test is
inverted then. `check_catalogue.py` checks that every known gap with unit or wiring
tests has such a todo (or marked Rego test), on a test the case references (not a
`describe`, not skipped), and every todo a gap.

**Reasons.** The verifier answers a wallet only "error during receiving"; the
runner reads the reason from the verifier's log (`VERIFIER_WORKLOAD`), as
`verifier:<words>`. The authorization server's OAuth error is `hydra:<error>`.
Before each login the runner marks the newest log line of each verifier and guard
pod, and reads only what comes after it; when a mark fails it reads the time
since the login, and the evidence says so, as it says a pod whose log kubectl
could not read. With an older kubectl (see above) a read sees one pod only. The
reason is the newest one after the mark, not tied to the attempt: another login
on the same verifier or guard meanwhile (another run, or a user on a shared
target) can give it. Run one suite at a time per target, on a target nobody else
logs in to.

**What a live run changes on the target.** The guard, dsp, network and oauth
cases change the target (logins, lockouts, revocations, policies), so they are
played only when the target file says it is a test target (`TEST_TARGET=yes`);
otherwise they are skipped. Only the exposure cases just read.

- The guard cases log in many times and are refused: each refused login counts
  toward the lockout of the caller's address and holder. The lockout case (run
  first) learns the runner's own address key: the address lockout that ends
  exactly when the runner's holder lockout does. After each later refusal the
  runner lifts its own two keys through the guard's admin API (token read from
  its Secret), and no other key. The address key is kept in `.state/` (ignored
  by git), so a later run can lift a lockout an interrupted run left behind.
- The revocation cases (guard, connector) issue new credentials and revoke them
  at the status list service, for good. On a W-Stack whose status list is written
  and read in different bit orders (NEG-WSTACK-001), each revocation also makes
  the verifier read another index of the same byte as revoked: on a shared status
  list that can be someone else's credential. Each new credential is presented
  once before it is revoked, so a refusal after the revocation is its own.
- The client case registers a client that is not first-party at the
  authorization server, and deletes it.
- The outage cases add a NetworkPolicy labelled `negative-test=outage` that
  cuts one caller (the guard, the connector) off one dependency, and remove it
  when the case ends. Shared services are never stopped. The target's network
  plugin must enforce NetworkPolicies. The policy allows the caller everything
  else: on a target whose own policies restrict the caller's egress, it widens
  them for the case's duration.
- The network cases start probe pods labelled `negative-test=probe` (one in a
  new namespace, one in the W-Stack namespace) and delete them. They need the
  W-Stack network policies applied (`infrastructure/networkpolicy`); without
  them they are skipped.
- The exposure cases only read.
- Before and after a run that includes a guard, dsp or network case, the
  runner deletes, in every namespace, what an interrupted run may have left:
  NetworkPolicies labelled `negative-test=outage`, pods and namespaces labelled
  `negative-test=probe`. That also ends another run's outage: one such run at a
  time per target. A run of only the exposure or oauth areas does not sweep.
- For the internal APIs the runner opens kubectl port-forwards on `127.0.0.1` of
  the machine it runs on: any local process can use one while it is open. The
  guard's admin API, the connector and the signer (which signs with the trusted
  issuer's key) are held for the run's duration; the authorization server's admin
  API, the status list service's revocation API and the test issuer only for the
  call. With `KUBE_SSH` they also listen on `127.0.0.1` of the ssh host, for any
  process there.

**Results.** The live run on the test host of 14 Dec 2026, with its findings:
[`docs/icam/negative-results-2026-12-14.md`](../../docs/icam/negative-results-2026-12-14.md).
It ran the code of that day: the verdict rules have changed since (see its own
note).

**The report.** `results.md` and `results.json` write every host of the target
(its URLs, `*_HOST` settings, DID hosts and datastores) as
`<first label>.<target>`, their domain as `<target>` (so another host of it
becomes `<first label>.<target>` too), IPv4 and IPv6 addresses as `<ip>`, and the
ssh host (its user, its host and the host name an ssh alias stands for) and the
kubectl contexts as `<target>`, so the markdown can be committed as evidence.
Check it before you do: a name of the target that is in none of its settings
stays readable. The console output is not redacted.
