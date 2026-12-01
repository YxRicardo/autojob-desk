# AutoJob

AutoJob is a Windows app for finding jobs, screening them against your preferences, and applying to jobs you select. It runs Claude Code, Codex, or Google Antigravity in a local terminal and gives the agent a visible Chrome browser for search and application work.

![Applications tab with fictional candidate and job data](docs/screenshots/application-candidates.png)

## Quick start

1. Install [Node.js 24](https://nodejs.org/) and [Google Chrome](https://www.google.com/chrome/) on Windows.
2. Run the following commands in the project folder.

   ```powershell
   npm ci
   npm start
   ```

3. Open [AutoJob](http://127.0.0.1:4200), select English in the header, and sign in to the agent you want to use. The npm installation includes Codex. Install Claude Code or Google Antigravity separately if you prefer either of those agents.
4. Upload your resume in **Profile**. Add reference files with your preferences and constraints if you want the second screening stage to run.

AutoJob saves your language choice on this computer. It applies the choice to the web interface, notifications, and newly started agent conversations. Start a new conversation after switching languages so the agent receives the new language instruction. In English mode the app asks the agent to use English and hides output it identifies as another language. Language detection can miss short or mixed-language text. Original documents, screenshots, and posting evidence remain available separately in their original language.

You can also run [start.cmd](start.cmd) to start with a console window or [start-background.vbs](start-background.vbs) to run in the background. The background launcher writes to `logs/ui.log`. Select **Quit** in the web app or run [stop.cmd](stop.cmd) to stop the service.

## Search and screen jobs

In **Search**, choose a job board, enter your search criteria, and set the number of postings to collect. An optional company limit excludes companies where you have already submitted that many applications.

1. **Initial match.** The agent rates each posting using its text, your latest resume, and the current query. The ratings are **High**, **Medium**, **Low**, and **Unavailable**. A posting that explicitly rules out visa sponsorship is unavailable, whatever the resume fit. The agent saves the exact evidence. An unstated policy stays unknown.
2. **Reference screening.** After the initial results are saved, AutoJob starts a fresh conversation for eligible high and medium matches. It sends posting facts and your reference files. The initial reasons and conversation history stay in the first session. The second agent assigns **Priority application**, **Try applying**, or **Do not apply**, with reasons, matches, and gaps. Hourly contract roles are marked **Do not apply** from the posted pay and engagement evidence and bypass the second agent. If references are missing, the app keeps the initial results and marks screening as pending.

In **Results**, inspect each stage separately, open the original job posting, or export the results as CSV. Re-judging a saved run uses the latest resume and the original query, then starts a fresh screening conversation. Deleting a run removes that run's saved results. Active searches and runs with unfinished applications are protected against deletion.

AutoJob skips already submitted and manually excluded jobs in later searches. An application skipped for a documented requirement of the posting can also be excluded. The **Excluded jobs** panel shows the reason and lets you restore a job. Exclusions are matched by link or company, title, and location and leave the saved search judgments intact. Jobs previously marked unavailable for explicit non-sponsorship can be skipped again. A low match can be reused for 30 days for the same resume contents and query. Use the re-evaluation option to reconsider past judgments.

Job ratings come from the agent's judgment about requirements, level, experience, and preferences. The first stage records evidence for fixed exclusions separately from its assessment. The second stage treats confirmed hard conflicts as **Do not apply**, uncertain requirements or reasonable stretches as **Try applying**, and strong fits with no known hard conflict as **Priority application**.

The [search procedure](SEARCH.md) and [screening procedure](SCREEN.md) describe the decision rules and file formats.

## Apply to selected jobs

### Prepare your application materials

1. Upload a PDF named `Resume.pdf`, or place a PDF in `resume/` and choose it with `resumeFile` in `application-materials.json`.
2. Create `knowledge-base.md` at the root with the facts you want the application agent to use. For a different file, put it in `local/` and choose it with `knowledgeBase` in the configuration.
3. Open **Applications** and verify the resume and knowledge base listed for the batch. Start with the [fictional knowledge base](examples/knowledge-base.example.md) and [sample configuration](examples/application-materials.example.json).

The queue snapshots its inputs at launch. Resume tailoring is optional and off by default for new queues. With it off, each job uses the frozen base PDF. When the site already lists a copy of that exact version uploaded by an earlier queue, the agent can reuse the site's copy. With tailoring on, the agent generates, reviews, and registers a separate PDF for each job. You can download the registered PDF and its editable source.

To use tailoring, install Python 3.12 and Poppler. Make sure `pdftoppm` is on your PATH and run the following commands.

```powershell
python -m pip install -r requirements.txt
pdftoppm -v
```

Set `AUTO_JOB_PYTHON` or `AUTO_JOB_PDFTOPPM` to select specific executables. The app can also locate a bundled Codex Python runtime on Windows. See the [resume tailoring procedure](skills/tailor-resume/SKILL.md) for the PDF and review process.

### Fill and review applications

The **Applications** tab lists jobs with completed **Priority application** or **Try applying** verdicts. Select the jobs you want and start a queue. AutoJob checks the saved verdicts and runs each selected job in its own agent session.

By default, the agent fills the form, captures each step, and stops before the final submission. The review shows the answers, their sources, and screenshots. Check the draft and select **Approve submission**, **Request changes**, or **Do not apply**. An approval is tied to the exact draft and permits one final click after the agent rechecks the form. Changes and additional steps require a fresh review. Terminal replies cannot approve submissions.

**Fully automatic applications** is off by default. If you enable it and confirm the queue, the agent still saves a review and verifies the submission through the service. It then submits without waiting for your approval. Missing information, CAPTCHAs, and some verification prompts still require your help. A fully automatic queue can send an application email directly only to an address on the employer's domain and with Gmail send access enabled.

Use the batch notes for facts such as your start date or expected salary. Required declarations are listed in the review warnings. The agent leaves optional marketing consents unchecked. If a site sends an email code after the final click, the app can authorize the next click after retrieving a fresh code or receiving your confirmation through **I entered the code**. Previously saved read-only preview queues remain available as history.

### Handle interruptions

- **Set aside** moves a waiting job to the end of the queue, closes its browser, and keeps its saved resume and form progress. Resume the queue to start a fresh session and review the refilled form.
- **Skip this job** leaves it out of the current queue. You can also exclude it from future searches and queues.
- **Fill manually** gives you control of the open browser and stops the agent's access to the job. After handling the form, record whether you submitted, were unable to submit, or are unsure.
- **Pause** stops the session while keeping the saved progress and resume. Resuming reopens the application and refills from matching saved steps. The next review uses new screenshots.
- If submission may already have happened, the app records an uncertain outcome. Check the employer site before trying again. Approval state is cleared when the service stops.

The detailed [application procedure](APPLY.md) covers declarations, verification, email-only postings, and outcome recording.

### Reuse answers

The optional `application_qa.json` holds confirmed answers and their source facts. The agent checks the wording, conditions, and jurisdiction before using an answer. Changing a referenced knowledge-base section makes its dependent answers pending. To inspect the question bank, use `node scripts/application-qa.mjs` with `validate`, `pending`, or `sections`. Use `rebind "<section heading>"` after checking that the saved answers and quotes still agree with the source.

When you give the agent a new fact, it can propose an answer. Review these in **Applications** and choose whether to create an entry, replace an answer, add an alternate wording, or discard it. You can also add an answer manually. Only confirmation in the web app writes to the local answer ledger. Job-specific answers stay with their applications.

The ledger is append-only and connected records are verified by hash. Entries with changing facts such as work authorization, salary, or availability have review dates. You can deactivate a saved answer or retire it with its alternate wordings while retaining the ledger history. The app can use confirmed answers in a running queue. The ledger is used to answer application questions and does not feed resume generation. Keep passwords, one-time codes, and identity or card numbers out of the question bank and queue notes.

## Sign-in and notifications

- **Site accounts.** In **Profile**, save site-specific credentials for agent sign-in. An application session can create an account or reset a password when needed. Complete CAPTCHAs and phone or authenticator prompts in Chrome. Follow the [account workflow](ACCOUNTS.md) for details.
- **Gmail.** In **Profile**, connect Gmail using your own Google OAuth client. Read access lets the app fetch verification codes and same-site links. Send access is optional and lets the app submit a reviewed application email when the posting lists email as its only application route. The app uses the approved draft, the employer address from the posting, and the registered resume. Choose your Google account yourself when a site opens a Google sign-in page.
- **Telegram.** In **Profile**, add your own bot token and pair your chat. Telegram can carry waiting prompts, reviews, and results. Text replies go to the agent terminal. Approval uses buttons and requires confirmation. You can mute categories and turn off screenshots. Telegram receives any personal information included in notifications.

Telegram notifications can be muted by category. The computer must remain awake and AutoJob running to receive replies. Review buttons expire when the service restarts or the draft is replaced. Gmail verification codes are selected from mail about the relevant site. For a post-submit verification, the code must come from a message received after the submission attempt.

The UI service listens on loopback. Local private data includes `resume/`, `reference/`, `runs/`, `secrets/`, browser profiles, and custom application materials. Git ignores these paths. Credential storage uses encryption and Windows DPAPI for the local key. The selected agent provider can receive resume, reference, posting, or form contents as part of executing a task. Codex runs browser and application sessions in a workspace-write sandbox with shell network access to reach the local API. Gmail and Telegram are optional.

## Local files and configuration

| Path | Contents |
| --- | --- |
| `runs/<timestamp>-<board>/` | Search inputs, raw postings, initial judgments, reference-screening input and results, and final CSV and JSON exports. |
| `runs/<timestamp>-applications-<id>/` | Queue state, frozen materials, each posting and review, form progress, and application results. Tailored resumes are stored under the corresponding job. |
| `boards.json` | Job boards available for search. |
| `ui/server.mjs` | Loopback server, API, and agent terminal. |
| `ui/agent.mjs` | Agent discovery and launch, including the English Chrome profile for browser sessions. |
| `scripts/jobs.mjs` | Run preparation, validation, and export. |
| `ui/public/` | Web UI and terminal display. |

The default port is `4200`. Set `AUTO_JOB_PORT` before starting to use another port. Use that same value when stopping. One server owns a data directory at a time. Following an interrupted shutdown, restarting the server pauses incomplete queues and keeps saved search results.

Each search run contains these files.

| File | Contents |
| --- | --- |
| `run.json` | Search criteria. |
| `rows.json`, `jobs.json`, `prepared.json` | Collected rows, posting briefs, and deduplicated jobs with stable keys. |
| `judged-with.json`, `history-excluded.json` | Resume and query fingerprints used for matching, and jobs omitted from the run. |
| `initial-results.json` | First-stage verdicts saved before the agent reads reference files. |
| `screening-input.json`, `screening.json` | Posting facts for the second agent and its verdicts with reasons, matches, and gaps. |
| `workflow.json`, `screening-state.json` | Stage, handoff, and progress information. |
| `results.csv`, `results.json` | Final exports preserving both stages. |

The agent controls are in the terminal header. **New session** or **Stop** cancels any pending screening handoff and pauses an active application queue. **Update CLI** runs the corresponding updater for the installed agents. Codex uses the npm version pinned by this project.

## Development and local tests

Run `npm test` for the automated suite. It uses fictional jobs and local services. To try the browser flow, install the resume-tailoring dependencies above, run `npm run test:browser`, and open [the fixture app](http://127.0.0.1:4207). It starts an isolated server and a fictional application form. In **Applications**, select a fixture job, enable **Tailor a resume for each job**, start the queue, and review the draft. The form at port `4208` accepts only the fictional candidate and the registered fixture PDF after approval. Use `Fictional Candidate` and `fixture@example.invalid`. Keep development tests on local fixtures.

## License and attribution

AutoJob is distributed under the [MIT License](LICENSE). It began as a standalone adaptation of the job-search workflow from [JobPilot](https://github.com/suxrobGM/jobpilot) by Sukhrob Ilyosbekov. The license includes JobPilot's copyright notice.
