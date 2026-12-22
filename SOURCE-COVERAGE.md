# Public E-Cell NIT Silchar source coverage

Snapshot taken 22 December 2026. The crawl used the official website sitemap, links found on its public pages, and route files in the published website repository. It identified 40 reachable or advertised URLs, of which 37 returned HTTP 200.

The GitHub inventory covered all 19 public repositories listed by Ecell-NITS, including two empty repositories. The default-branch snapshots contained 2066 files. The scan downloaded 977 candidate text files for review. An inventory entry establishes the presence of a file, and the request log establishes a page's status at the time of the crawl.

The searchable collection contains reviewed public facts relevant to E-Cell, with a source and an edition or context where available. Coverage includes active public pages, archived event schedules and rules, role rosters, alumni profiles, blog summaries, and materials from the named Srijan editions. Placeholder data, unverified dates, internal implementation details, and applicant or account data are outside the indexed collection. Public rules and published signup instructions may be indexed without querying private registration records.

## Poster, PDF and older-branch pass

The second pass enumerated 136 public branch heads across the organisation. It compared 65 non-default branch trees against the previously reviewed default snapshots for the five event-site repositories: `ecell-website-2026`, `e-cell-website-22`, `Srijan-22-Website`, `Srigen-2023` and `Incand24-frontend`. It also checked selected event-related branches of the registration repositories. The comparison was at the branch tips, not each intervening commit.

The review prioritized event artwork and public content files over gallery photos, technical assets and duplicates. It used OCR to triage posters, visual checks to confirm important details, and text extraction and rendered pages from the 41-page recruitment brochure. The indexed notes include poster cutoffs and prize announcements, the EIC 2025 dates and venues from earlier branches, brochure department roles, and the institute newsletter's Tecnoesis recap. A November 2025 Empresario plan remains labelled as a branch draft. The public default-branch sitemap, source files, development branches, and past posters do not prove future intake.

## Repository snapshots

| Repository | Branch | Revision | Files |
|---|---|---|---:|
| [Srijan-22-Website](https://github.com/Ecell-NITS/Srijan-22-Website) | main | `1cf76ee6e094` | 249 |
| [e-cell-website-22](https://github.com/Ecell-NITS/e-cell-website-22) | vite_newdev | `caa7e5a2c4d5` | 265 |
| [Srigen-2023](https://github.com/Ecell-NITS/Srigen-2023) | dev | `415153ab6c88` | 120 |
| [Srigen-2023-api](https://github.com/Ecell-NITS/Srigen-2023-api) | main | `42a2ed0365e1` | 52 |
| [e-cell-website-22-api](https://github.com/Ecell-NITS/e-cell-website-22-api) | dev | `941a2628d548` | 28 |
| [ecell-recruitment-23-api](https://github.com/Ecell-NITS/ecell-recruitment-23-api) | dev | `c7c58066b4ac` | 12 |
| [E-cell-app](https://github.com/Ecell-NITS/E-cell-app) | main | `89eab77de0cc` | 225 |
| [Incand24-backend](https://github.com/Ecell-NITS/Incand24-backend) | master | `a5317306c35c` | 63 |
| [Incand24-frontend](https://github.com/Ecell-NITS/Incand24-frontend) | main | `45f4b937fb30` | 435 |
| [.github](https://github.com/Ecell-NITS/.github) | main | `b868a337f93c` | 3 |
| [P-I-Connect](https://github.com/Ecell-NITS/P-I-Connect) | main | Empty | 0 |
| [Alumni-Connection-Portal](https://github.com/Ecell-NITS/Alumni-Connection-Portal) | main | Empty | 0 |
| [tech-recruitment-24](https://github.com/Ecell-NITS/tech-recruitment-24) | main | `704737710c6e` | 23 |
| [Currenci](https://github.com/Ecell-NITS/Currenci) | dev | `233442aef6dc` | 131 |
| [restaurant-website-2025](https://github.com/Ecell-NITS/restaurant-website-2025) | main | `48b7f8f27fd3` | 30 |
| [e-cell-website-25-api](https://github.com/Ecell-NITS/e-cell-website-25-api) | master | `3caa309aa8bb` | 77 |
| [event-registrations-api](https://github.com/Ecell-NITS/event-registrations-api) | main | `beb19c3a2f6e` | 28 |
| [ecell-website-2026](https://github.com/Ecell-NITS/ecell-website-2026) | main | `1727a8e2363f` | 289 |
| [eic-registration-api](https://github.com/Ecell-NITS/eic-registration-api) | main | `7c1168e3bc33` | 36 |

## Current-site request log

| Path | HTTP status |
|---|---:|
| `/` | 200 |
| `/about` | 200 |
| `/alumni` | 200 |
| `/alumni/Aditya-Singh` | 200 |
| `/alumni/Kulpradip-Bharali` | 200 |
| `/alumni/Mayank-Yadav` | 200 |
| `/alumni/Pankaj-Kushwaha` | 200 |
| `/alumni/Prince-Joshi` | 200 |
| `/alumni/Priyam-Dutta` | 200 |
| `/alumni/Roshan-Farhan` | 200 |
| `/alumni/Vikalp-Sahni` | 200 |
| `/blogs` | 200 |
| `/brochure` | 404 |
| `/change-password` | 200 |
| `/contact` | 404 |
| `/EIC-2026` | 200 |
| `/EIC-2026/adoshuffle` | 200 |
| `/EIC-2026/boardroom-trivia` | 200 |
| `/EIC-2026/campus-capitalist` | 200 |
| `/EIC-2026/chairmans-conclave` | 200 |
| `/EIC-2026/the-deal-room` | 200 |
| `/EMINENCE` | 200 |
| `/EMPRESARIO` | 200 |
| `/ENGENIUS` | 200 |
| `/events` | 404 |
| `/forgot-password` | 200 |
| `/gallery` | 200 |
| `/initiatives` | 200 |
| `/login` | 200 |
| `/recruitment` | 200 |
| `/recruitment/apply/other` | 200 |
| `/recruitment/apply/tech` | 200 |
| `/recruitment/apply/tech/ai` | 200 |
| `/recruitment/apply/tech/uiux` | 200 |
| `/recruitment/apply/tech/web` | 200 |
| `/recruitment/success` | 200 |
| `/robots.txt` | 200 |
| `/signup` | 200 |
| `/sitemap.xml` | 200 |
| `/team` | 200 |

The sitemap-listed Events page returned 404. An initiative link or a page shell does not establish that a competition programme is published. Historical dates and rules in the knowledge base remain edition-specific.
