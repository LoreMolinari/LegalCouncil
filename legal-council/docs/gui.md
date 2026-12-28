# Use the web interface

This guide follows one case from documents to analysis. The screenshots show the civil demo case with the offline mock provider. To see the same screens, run `npm run demo` from the repository root.

## Open it

Run `npm run setup:all` once to install and build the app. Then `npm start` starts the local server and opens the browser. The terminal prints a link that contains a key for this server process. If the page says it is not connected, open the latest link from the terminal again.

The interface opens in Italian. To switch to English, use the language menu at the bottom of the sidebar. On first use, read and accept the notice.

| Page | What it is for |
| --- | --- |
| Dashboard | Recent cases and shortcuts |
| Cases | Search cases and create one |
| Analysis | Open the analysis of a case |
| Settings | Connection, language, provider, model, cost limits, and provider keys |

A new case needs a procedure type (civil or criminal), your role, and the start date of the proceeding. The name is optional. After you open a case, work through its tabs from left to right.

## 1. Documents

Choose the side that submitted the document and its classification, then drop the files. You can change both until the dossier is finalized.

![The Documents tab with side, classification and the upload area](../../docs/images/documents.png)

- **Formats:** PDF, DOCX, TXT, and MD. A scanned PDF has no text and is refused.
- **Hidden text:** text that is hidden in a DOCX file, by its own formatting or by a style, is not read. The extracted text shows `[testo nascosto omesso]` where it was, once per paragraph. Show the hidden text in your word processor to check what was left out.
- **Text that may be invisible:** the app keeps text in a DOCX file that is smaller than 4 pt or has nearly the colour of its background, such as white on white, and names the file after the upload. Such text can reach the dossier, so check the document first. White text on a dark cell, paragraph or run gives no warning. The check is not exact: if a table style shades only some cells, such as a dark header row, white text in its other cells gives no warning either, and white text in a dark drawn shape does give one.
- **Limits:** 10 documents per case, 50 MB per file, and 50 MB per case.

## 2. Dossier

The dossier holds the facts, the legal issues, and the timeline. It is the text that the simulation uses.

![A finalized dossier with the facts taken from the demo documents](../../docs/images/dossier.png)

1. Create a local draft, or an AI draft. A local draft stays on your computer. An AI draft sends the extracted text to the destination on the screen, after you agree.
2. Review and edit the text.
3. Select **Finalize dossier**. This locks the dossier and the documents. **Reopen dossier** unlocks them.

## 3. Simulation

Choose the provider, the model, and the number of simulations (1 to 10). Each simulation, or sub-run, plays the whole procedure independently.

![The Simulation tab with provider, procedure and cost cap](../../docs/images/simulation.png)

1. Select **Estimate cost**. The result shows the estimated total, the cost by role, and a suggested cap.
2. Select **Create run**. Nothing is spent yet.
3. Confirm the cost and select **Start run**.

A run stops by itself when the estimated spend reaches the cap. **Stop run** stops it after the current act. An interrupted run cannot be resumed, so create a new one.

## 4. Courtroom

Follow the hearing while the run is active, or replay it later. The table shows each role, its number of acts, and the latest speaker. **Transcript** shows the full text. Choose the simulation to watch under **Sub-run**.

![The courtroom table with the judge as the latest speaker](../../docs/images/courtroom.png)

## 5. Results and comparison

Each simulation ends in a simulated ruling with facts, law, reasoning, and operative part. The label says how it went for your side: favourable, partial, unfavourable, or not applicable.

![The Results tab with spend, transcript size and a simulated outcome](../../docs/images/results.png)

Use the export buttons to download the results. **Comparison** shows two runs of the case side by side.

## 6. Analysis

**Generate analysis** reads the completed runs and lists strengths, weaknesses, and actionable points. The text is Italian and comes from fixed templates, not from an AI call. A short mock run often has no strengths or weaknesses to show.

![The Analysis tab with actionable points](../../docs/images/analysis.png)

## Delete a case

**Delete case** is at the bottom of each case page. It removes the case, its documents, runs, and results. See [what deletion covers](privacy.md#delete-a-case).

## Related guides

- [Configure a provider](providers.md) and [all settings](configuration.md)
- [Troubleshooting](troubleshooting.md)
- [Privacy and local data](privacy.md)
