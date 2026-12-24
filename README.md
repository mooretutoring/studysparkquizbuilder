# Study Spark Quiz Builder

By Moore Tutoring. Turns PDFs, notes and review sheets into quiz questions for Blooket.

## How it works

`claude-app/index.html` is the quiz maker that reads PDFs, Word files, photos and
notes. `render-app/` is a small Node server that runs it as a normal website and
asks Claude for the questions.

## Put it on Render

In Render choose **New > Blueprint**, pick this repository, and fill in:

| Setting | What it is |
|---|---|
| `ANTHROPIC_API_KEY` | A key from the Claude Console. Enter it only in Render, never in this repository. |
| `CLASS_PASSCODE` | At least 8 characters. Visitors need it to make AI questions. |
| `DAILY_LIMIT` | AI quizzes per day for the whole site (default 50, resets at midnight UTC). |
| `CLAUDE_MODEL` | Optional. Defaults to `claude-opus-5-6`. |

If you use **New > Web Service** instead, set Language to **Node**, Build Command to `npm ci`,
Start Command to `npm start`, and add the settings above under Environment.

The daily count is kept in memory and resets when the server restarts, so also set a
monthly spend limit in the Claude Console.

Run it locally with `npm ci`, set the variables above, then
`npm start` and open http://localhost:10000.
