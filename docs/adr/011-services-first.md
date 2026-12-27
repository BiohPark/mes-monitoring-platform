# 011 The first screen is the business services, and what makes one Green

- Status: accepted · 2026-12-27 (V1)

## Context
The first screen counted signals by kind (web, OS, DB, application). Whoever looks at it at night has another question: which business is in trouble, why, and whom do I call. The answer was there, spread over a list, an alert and a maintenance page. Since S1 a service knows the systems it runs on, so the screens can be built the way the question goes: overview → service → system → signal.

A service's colour is a promise. "Green" that only means "nothing we happen to look at is Red" is the most expensive mistake a monitoring screen can make.

## Decision
- **Green means one thing**: everything the service needs is watched, is seen now, and is Green. Each thing missing for that has a name, and the worst one names the service:

  | reason | shown as | when |
  |---|---|---|
  | `red` | Red | a required signal is Red |
  | `unknown` | unknown | a required signal is unknown |
  | `switched_off` | unknown | a required signal, its system or its source is switched off: a question nobody asks any more |
  | `not_watched` | unknown | a system the service runs on has no signal that counts for it (one that is off and not required counts for nothing) |
  | `no_required` | unknown | nothing the service has is marked as required |
  | `amber` | Amber | a required signal is Amber |
  | `optional_red` | Amber | only a signal that is not required is Red |
  | `hold` | hold | a required signal is under maintenance or held |
  | `green` | Green | none of these |

- **Red comes before unknown, unknown before Amber.** What is known to be broken is acted on first; what cannot be seen may be just as broken.
- **Judged on reading, not stored.** `judge` in `services.js` is a pure function over the signals as they are now. There is no state of a service in the database, so none can be older than the signals beside it.
- **One reading feeds the overview, a service and a system** (`summary.js`), so none of the three contradicts another about it, and requests that arrive together may share it. It is several statements one after the other, not a snapshot of the database; the signal list makes a reading of its own, by the same rules.
- **Seen now** is what the engine judged in its last cycle: a sample that expires is noticed at the next one that does not wait for an answer of that source, so Green can outlast its sample by about a cycle — a collection that stops altogether is said by the screen itself.
- **The server says what is so, the browser says it in words** (`evidence.mjs`): reasons travel as codes, as everywhere in MMP.
- **A signal that is not required never makes a service unknown or Red by its own state.** That it is Red is said, as Amber. Switched off it no longer watches its system, and a system nobody watches does make the service unknown.
- **Whom to call goes by what failed**: something the system reported → the system's contact, then the service's (the other way round when the signal is the service's own); something MMP could not do → whoever runs MMP. One exception: the drive or the queue a signal asks about is not in the answer (`instance_missing`) → the system's people, who know whether it was renamed. A screen never says the business has stopped: MMP does not know that.
- **Contacts are for everybody who signs in**, not for a wall: a role and an extension that only administrators can see help nobody at night.
- **While what is shown is not the present** it stays on the screen, dimmed, with its time. An empty page would be worse, an undimmed one would lie.
- **Without a service in use** the first screen is the board it was before.

## Alternatives
- Widgets for services on the old board: the board is a layout somebody made; whether the first screen answers the question should not depend on that. (A widget for the wall may come: the wall is a layout.)
- A weight or a share per signal ("70 % available"): asks the site for numbers nobody has, and hides the one signal that matters.
- Amber before unknown: calmer screens, and a dead collector behind a full disk.
- Storing a service's state with its history: needed for trends of a service, which is another bundle; the present does not need it.

## Consequences
- **An upgraded site sees services as unknown that looked fine before**: one of their systems has no signal, or a required signal is switched off. That is the point, but it has to be read once with the people who run the service.
- `required` belongs to the signal, not to the pair of signal and service: a signal of a shared system is required by all of its services or by none. A site that needs it otherwise makes a second signal and names the service on it.
- The whole present is read for one system's page as well. That is what makes the pages agree; it is one read of some hundred to a thousand rows, made at most once at a time.
- The history of a service (since when it is so, how often) is not known: a screen shows since when the signal named beside it is so.

## Revisit when
- A site has several services that need the same signal to a different degree.
- A site has so many signals that one reading takes a noticeable part of the five seconds between two of them.
