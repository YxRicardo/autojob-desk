# Resume artifacts

Use the `batchDir` and `workDir` from the authorized context. Save a JSON file in `workDir` with the exact `jobUrl`, actual `sourceUrl`, selected `title` and `company`, complete `description` and `complete: true`. Then run:

    node scripts/applications.mjs posting <batchDir> <posting-json>

If the reply reports `reused: true`, use its registered `resumePath`. Otherwise prepare `resume-draft.json` in `workDir`. Include the candidate's name, contact and sections. Use a unique `heading` for each section. Supply `text`, `entries`, or both. The file supports an optional `headline`, `fontSize` and per-section `pageBreakBefore`. Use only facts verified against frozen inputs. A minimal draft has this shape:

    {"name":"Fictional Candidate","contact":[{"text":"fixture@example.invalid"}],
     "sections":[{"heading":"Experience","entries":[{"title":"Example role","bullets":["Local demo only."]}]}]}

    node scripts/applications.mjs render <batchDir> <resume-draft-json>

Read `qaPath` for extracted text and URLs. Open every image listed in `pageImages`. Check for clipping, blank pages, incorrect facts and misplaced sections. Fix defects and render again when necessary. For a usable unregistered draft, review that version and continue to registration.

Save a review JSON in `workDir` with the exact `artifactPath`, booleans `factsChecked`, `summaryChecked`, `sectionsChecked`, `linksChecked` and `visualChecked`, a `pagesReviewed` list containing all page numbers in order, and brief `notes` recording the review.

    node scripts/applications.mjs register-resume <batchDir> <review-json>

Use the registered `resumePath` returned by the command. If required facts or rendering tools are missing, run `waiting` and explain what is needed.
