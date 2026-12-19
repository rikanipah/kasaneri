### [简体中文](../README.md) | English

---

# Kasaneri

# Note

> **Most of this project was wished into existence through vibe coding. It is an experimental attempt at some of my own ideas.**
>
> The needs this app serves are **highly personal**, and it still needs testing and refining through my own long-term use. An installer exists, but only as a reference for how the ideas could be implemented; **other users' experience was not considered**!! The Assets in each Release are the builds I was using at the time.
>
> This project is published **only** to provide a reference for ideas and implementations, and to keep a record. It still needs long-term adjustment and optimization through my own use—which means **it is all BUGS**!!

## What is this

![Kasaneri](assets/workspace.jpg)

Kasaneri is a desktop learning tool based on theories such as the [FSRS memory algorithm](https://github.com/open-spaced-repetition/free-spaced-repetition-scheduler) and [incremental reading](https://www.masterhowtolearn.com/2018-10-28-why-i-switched-to-supermemo/), borrowing ideas from [SuperMemo](https://supermemo.guru/wiki/SuperMemo_Guru), [Anki](https://apps.ankiweb.net), and [Syncthing](https://syncthing.net).

Kasaneri separates the learning workflow into **three independent window zones (To-do / Review / System)**. See Core Features below for details on zones, cards, and relationships:

- **To-do Zone**: The space for working through understanding and logic. The To-do tree captures the logical links and knowledge relationships discovered while wandering through reading material, refining and splitting them until the material feels workable. Its ultimate goal is to **produce test cards and extract cards while leaving behind the tree of thought**. The To-do scheduling algorithm helps pace reading and reduce review load, though there is no ideal algorithm yet—it mainly serves as a catch-up aid.
- **Review Zone**: Built around the FSRS spaced-repetition algorithm, pushing prepared test cards for **both understanding and review**. Whenever a logical chain breaks down—or a test card still needs editing and fleshing out—you can return to the To-do zone to keep working through it until the logic clicks.
- **System Zone**: An **intuitive space for organizing and querying knowledge**. It connects extract cards and related cards through the System tree and Relation tree into a browsable tree/graph structure for quick reference and overview.

See [CODE.md](development/CODE.md) for the code structure and [PERFORMANCE.md](testing/PERFORMANCE.md) for performance benchmarks and tests. This project uses the MIT license; the full text is in [LICENSE](../LICENSE) at the repository root.

## Why I made this

1. In Anki, once a card is suspended, there is rarely motivation to come back to it. Suspended cards pile up until you never want to touch them again. I wanted a mechanism that keeps pushing problematic test cards back to me so I am forced to revise and improve them.

2. Inspired by [incremental reading](https://www.masterhowtolearn.com/2018-10-28-why-i-switched-to-supermemo/), some cards require a prerequisite memory foundation before they can be understood and remembered. For example (card A), the Van 't Hoff isobar equation:

   $\displaystyle \left( \dfrac{\partial \ln K^\ominus(T)}{\partial T} \right)_p = \dfrac{\Delta_r H^\ominus}{RT^2}$

   requires familiarity with what $K^{\ominus}(T),\ R,\ \Delta_{r}H^{\ominus}$ mean in chemistry (nearby fields A1, A2, A3), as well as what a derivative means in mathematics (more distant field B1). Without that prerequisite memory foundation, rote memorization is inefficient.

3. I like Obsidian's workflow and prefer editing notes in Markdown + LaTeX.

4. Why not write a plugin? Plugins are constrained by the host app—many underlying models would need heavy rewrites, and features cannot dynamically interlock. AI agents are now strong enough that there is little cost beyond an empty wallet and lost time.

5. I was free, it sounded fun, and I wanted to learn the process and knowledge by building it.

## Core Features

### Three Card Types & Three Relationships

#### Three Card Types

| Card | Role |
| --- | --- |
| **Topic Card** | A **logical thought node** created while working through material; a transitional card for producing extract and test cards. |
| **Extract Card** | The **minimal atomic unit of a knowledge point**. "Minimal" means: if understanding or explaining this card depends on A, B, and C, you do **not** repeat the explanations of A, B, and C inside this card—instead, you jump to cards A, B, and C via card relationships. Extract cards are organized in the System zone into a knowledge network or tree. |
| **Test Card** | An **FSRS spaced-repetition card** that tests whether you remember and understand a specific card—the core of the entire system. |

#### Three Relationships

| Relationship | Role |
| --- | --- |
| **Direct Cards** | Cards left with parent/child or sibling links in the relation tree from wandering through the To-do tree. They only record the path of thought and do not automatically create other relationship types. |
| **Related Cards** | Free-form links you can manually create whenever two cards feel connected; one of the core relationships used to weave a searchable knowledge graph in the System zone. |
| **Prerequisite Cards** | Expresses the requirement that **"without a memory foundation in A, understanding and remembering B is impossible."** Manually set and restricted to test cards only, it locks the review queue: until A meets the "understood" criterion, B will not be pushed for review. Since "understanding" is hard to measure directly, it is currently approximated by reaching a configured FSRS scheduled interval. |

### Review Zone

Scheduling uses [ts-fsrs](https://github.com/open-spaced-repetition/ts-fsrs) (FSRS-6 / FSRS-7 switchable), and parameter optimization calls the official [@open-spaced-repetition/binding](https://github.com/open-spaced-repetition/ts-fsrs/tree/main/packages/binding). Most behavior mirrors Anki, with several deliberate differences to fit the rest of the workflow:

#### Suspend Split into "Pause to To-do" and "On Hold"

- **Pause to To-do**: Removes the test card from review and sends it to To-do so the To-do algorithm keeps pushing it for revision or logical rework. Clicking "Return to review" sends it back to FSRS (either preserving prior memory or restarting as a new card), keeping all historical logs and supporting undo.
- **On Hold**: Marks the card with `hold`, removing it from both To-do and review queues while keeping it browseable in the Card Browser so you can decide whether to keep or delete it.

#### Prerequisite Cards (Pure FSRS Memory Lock)

Prerequisite links are **manually configured**, restricted to **Test Card ↔ Test Card**, and **only gate the FSRS review queue**.

Once a prerequisite test card enters the review state and its scheduled interval reaches the **memory prerequisite interval** (default: 4 study days, configurable per review deck), dependent cards unlock automatically. Multiple prerequisites must all be satisfied, and locks propagate across multi-level chains.

#### Leech Counter

When a test card hits the consecutive "Again" threshold (default: 4), it automatically pauses to To-do and receives a `leech` tag with the cumulative count (e.g. `leech(6)`). After revising it in To-do and returning it to review, it can start a fresh cycle as a new card.

#### Priority

Borrows SuperMemo's 0–9 priority (0 = absolute priority, 1 = highest, 9 = lowest, inherited by children). It does not affect FSRS calculations; it only affects push intervals and ordering when a card is in the To-do queue.

#### Deck Triage

Because test cards in the Review zone are projected directly from the To-do zone, the To-do tree's hierarchy cannot simply double as FSRS decks. All newly created test cards land in the **Default Deck**, where the **Triage** workflow lets you step through and file them into nested review decks.

### To-do Zone

Inspired by SuperMemo's incremental reading, with scheduling currently based on Foliole plus directory dispersion and priority adjustments.

| Action | Follow-up |
| --- | --- |
| **Read** | Finishes this reading pass and schedules the next push after a growing interval. |
| **Later** | Defers by a fixed number of study days (default: 1) while preserving current interval and rep count. |
| **Move to end** | Moves the card to the end of the current queue without consuming today's quota. |
| **Done** | Marks the card completely finished and stops pushing it. |
| **Return to review** | Sends a paused test card back into the FSRS review queue. |

From either the Review or System zone, you can jump back to the current card in the To-do tree via "Focus in To-do" to continue working through its logic.

### System Zone & Four Trees

- **To-do Tree (top-right in To-do)**: The folder and card tree grown naturally from thought wandering, with card-type filters and drag-and-drop hierarchy editing.
- **Review Tree (top-right in Review)**: Nested review decks and test cards for FSRS deck settings and review.
- **System Tree (top-right in System)**: Nested system folders and extract cards for filing, triage, and knowledge lookup.
- **Relation / Memory Tree (bottom-right, shared across all three zones)**: Displays the current card's **Prerequisite**, **Related**, and **Direct** branches for inspecting and editing relationships.

## Installation

Download the Windows installer or Linux x64 archive from [GitHub Releases](https://github.com/rikanipah/Kasaneri/releases). SHA-256 checksums are provided on the same page.

### Windows

1. Download `Kasaneri-Setup-<version>.exe`.
2. Run the installer and follow the wizard. It installs per-user under `%LOCALAPPDATA%\Programs\Kasaneri` without admin privileges.
3. The binary is unsigned, so Windows SmartScreen may warn you—click "More info → Run anyway".
4. On first launch, choose a folder for your library (either create an empty one or open an existing library to keep its settings).
5. Your library is just a plain folder (`library.sqlite`, `assets`, `cache`); upgrading or uninstalling never touches or moves it.
6. Uninstall via Windows Settings → Apps → Kasaneri → Uninstall, or from the Start Menu.

To upgrade an existing installation, quit Kasaneri first, then run the new installer into the same directory to keep your library and settings.

### Linux x64

Download `Kasaneri-Linux.tar.gz` from Releases, extract it, and launch:

```bash
tar -xzf Kasaneri-Linux.tar.gz
cd Kasaneri-Linux
./run-linux.sh
```

## Other Details

### Editing & Formatting

Built on CodeMirror 6 with live Markdown preview, KaTeX math, table editing, and heading outline folding. Extracts, clozes, related links, and prerequisites leave color-coded highlight anchors in the source text—hold `Ctrl` and click an anchor to jump directly. Images can be pasted or dragged in.

### Data, Backups & Anki Import

Backed by a single SQLite database (`library.sqlite`), SHA-256 deduplicated attachments (`assets`), and rebuildable image previews (`cache`). Supports online snapshot export/import without quitting, with automatic snapshots keeping the latest 14 copies by default. Deletions soft-delete into Trash, writing a Markdown backup before permanent purge. Supports importing cards, media, FSRS memory states, and review history from Anki packages.

### Attachments

Attachments are embedded as document objects with copies stored inside the library. Settings → Files provides usage stats and lets you trash, restore, or purge unreferenced files.

### Sync

Supports direct peer-to-peer LAN / Tailscale sync over HTTP port 38641 with HMAC-signed timestamped requests.

## Known Limitations

- The To-do scheduling algorithm is not optimal.
- Combining FSRS with prerequisite locks is a forced hybrid and may affect FSRS scheduling behavior.
- The To-do editing experience is rough and may contain many display bugs; I lack UX polish experience and only refine or add features as I run into issues in daily use.
- Sync may still contain unknown edge-case bugs.
- And more.
