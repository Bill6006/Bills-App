# Bills Planner

A paycheck-first planner for bills, spending money, savings and loans, rebuilt from Bills Account Planner v117.

Every paycheck splits three ways: a fixed amount moves to your **Bills account**, a fixed amount moves to **Savings**, and the rest is **yours to spend**. The app works out those amounts so the Bills account never drops below your cushion and always carries enough into next month. It's a guide: it shows what each account *should* have today, and you keep your bank in line with it. You don't enter your real balances.

- **Installable PWA.** Add it to your home screen; it works offline and updates itself.
- **Private.** Everything is stored on your device, with two spare copies in case Chrome loses one (a phone that ran out of space can make it throw the main one away). A banner warns you when changes can't be saved, and several open copies of the app stay in step instead of overwriting each other. Optional **cloud sync** keeps an end-to-end encrypted copy on a small Cloudflare Worker, which only ever sees scrambled bytes. No accounts with anyone, no tracking. This repository contains only app code, never anyone's data.
- **Same math as v117.** The calculation engine in `src/engine` is a tested port of v117's formulas, with a short list of deliberate bug fixes.

## What's where

| Screen | What it answers |
|---|---|
| **Home** | What the Bills account should have today (and before today's bills), spending money left until payday, the next payday's split, anything that needs attention, what's coming up. |
| **Timeline** | Every payday, bill and withdrawal with running balances, by pay period or month, with a Today line. Extra income shows on the day it's received, in green, marked **Added to Unassigned**; it never changes the Bills account or Savings balances, and tapping it opens it to view or edit. Cards on a phone, a table on a desktop. |
| **Spending** | Budgets for the pay period or month, logging purchases and refunds, moving money between budgets, history with search, and trends. |
| **Plan** | Income, bills, spending budgets, savings and withdrawals, loans, safety net, Bill Optimization, backup and settings. |

Tap any big number to see how it was worked out. **What-if mode** (Plan or Settings) lets you try a change and keep or discard it; Home shows your real plan next to it.

## Spending from your bank

Instead of logging each purchase, import your bank's monthly **PDF statement** (for banks like Chime that only offer PDFs) or a transactions download (**CSV**, **QFX** or **OFX**) under **Spending › Import from your bank**.

- **It files purchases for you** when it's sure, using your own history: the stores you've used and the amounts. At a gas station a fill-up goes to Gas and a snack to Groceries, and amounts in between are left for you to pick. Every correction teaches it; a store can also be set to always use one budget, always ask, or always skip (**Plan › Bank import**, where **Stores it knows** can be searched by store name or budget, for example "kro" or "groceries").
- **Amount rules** (**Plan › Bank import › Amount rules**, or **File by amount at this store** on a store) file purchases by amount at a kind of store (any gas station, restaurant, grocery store or ATM) or one store: for example, at gas stations under $20 is Fast Food and $20 or more is Gas. Either side can be left to the usual learning. A rule comes before what the app has learned and a store's "always use" setting, and a store's own rule comes before its kind's; a store set to skip is still skipped, and "always ask", a possible duplicate of your own log or a possible bill still wait in To review, with the rule's budget suggested first. The import preview lists every purchase a rule filed so you can change one before importing; that changes only that purchase, never the rule. Rules only apply to new imports, never to purchases already filed.
- **To review** holds the rest: one tap for a suggested budget, **Split** to divide one purchase across budgets, or **Not spending**. Suggestions update as you go, so after one purchase from a store the others from it suggest the same budget. Each purchase counts in the pay period (or month) it was made, so filing a purchase from an earlier period doesn't change the current one.
- **Bills**: a charge that's one of your bills isn't spending. **Pick a budget › It's a bill** (or **Not spending › It's one of my bills**) marks it as one of your bills, or adds it as a new bill. The bank's text is remembered for that bill, so the next charge is recognized on its own. A bill gets one charge per due date: another charge at the same company in the same cycle (a snack at the gym you're a member of) is asked about instead of being hidden as the bill. If an older version filed charges that way, **Plan › Bank import** lists them so you can pick budgets. When a bill's latest charge is more than your plan has, **Plan › Bills** offers to change it to the new amount or keep yours. When a charge names one of your bills but its amount is far from the plan's, it asks "Looks like your phone bill" and lets you say what happened: the price went up (the bill changes from now on), a one-time extra (the planned amount is the bill and the rest comes out of a budget, Unassigned unless you pick another), or count it all as the bill. Bills named after a store where you also shop (Google Play Pass, Amazon Prime) only match by their whole name.
- **Not spending is skipped**, never counted as spending or income: transfers between your accounts, your paycheck, credit card payments and bills that are already in your plan. Card payments are recognized from the common issuers (Capital One, Chase, Discover, Amex, Citi, Synchrony, Apple Card and others) and store cards ("TARGET CARD SRVC PAYMENT" is paying off the card, not shopping at Target), while a bill that just says "autopay" or "payment" is matched to your bills instead. When a statement covers more than one of your accounts, money that leaves one and arrives in another (the same amount within three days) is a transfer whatever the bank calls it; a purchase and a refund never pair this way.
- **The preview shows what matters first**: what you spent in the file (purchases, less refunds), how many need a look and why ("First time at this store", "Looks like your phone bill, at a different amount"), then what was filed in each budget. Transfers, card payments, paychecks and planned bills are folded into **Not spending** with their count ("6 transfers · 1 card payment · 9 planned bills"); open it to see each group. The same groups fold up at the bottom of **To review**, where **It's spending** moves any of them back.
- **Nothing is counted twice**: transactions from earlier imports are recognized (the bank's id in QFX/OFX; date, amount and text in CSV, with identical same-day purchases kept apart), the same purchase from a CSV and a QFX is matched, purchases you logged by hand are linked instead of added (you're asked when a log is close but not exact, or dated days away from the purchase), and pending charges wait until they post. A whole import can be removed again.
- The first CSV from a bank shows how its columns were read so you can correct them once; after that the layout is remembered.
- **PDF statements** are read from their transaction tables: the column headings say which text is the date, description, type and amount, a table that continues on the next page is followed, and the store's bank text printed under its name is kept. Money in or out comes from the transaction type (Purchase, Refund, Fee, Transfer), money in / money out columns, the section (Deposits, Withdrawals) or the kind of account (a card or a bank account). Every table with a total line is checked against it, and the preview says whether everything added up. Scanned (picture-only) PDFs can't be read. The PDF reader ([pdf.js](https://mozilla.github.io/pdf.js/)) loads only when a PDF is picked and is cached for offline use.

## Spending trends

Spending › Trends charts what you spent each pay period. Each bar is split into what you logged to Unassigned (purple, at the bottom) and what you logged to your budgets (blue, above it), so the bar's height and the total above it stay the full amount spent. Each bar shows how much of it was Unassigned spending as a small dark purple amount just above its purple part. Where the blue part has no room, it sits inside the purple part near its top instead. It's left off when the amount is $0, when the whole bar is Unassigned (the total already says it), and on a bar too small to hold it cleanly; it also steps aside for the limit marker and average line and stays clear of the bars' rounded corners. The gold dashed line is your average spent, from the finished pay periods shown (hide one by tapping its bar); the average Unassigned spending per pay period is in "Average per pay period, by budget" below the chart. The grey marker on each bar is that period's spending limit: the spending money actually left after the Bills and Savings moves, even when budgets add up to more (unspent money never rolls into the next period), and a dot by the total shows its status: green for the current period, orange at 90% of the limit, red when over it. Tap a bar for that pay period's breakdown, including what's left of its limit (Leftover for a finished period, Remaining for the current one) or how far over it went. When a pay period's budgets add up to more than its spending money, Spending › Budgets and Plan › Spending budgets say by how much; nothing is adjusted for you. Home's Left to spend until payday (and its per-day amount) and the Spending summary use the same spending money, so every "left" and "over" figure agrees; each budget still shows its own amount. Hidden pay periods sit in a collapsed list under the chart, with their count, until you open it.

## See the effect before you save

While you edit a bill, a spending budget, extra income, a loan's payment, your monthly savings or your take-home pay, a preview shows what the change does to **Unassigned** (spending money left after budgets) in your current and next three pay periods: before → after and the difference, live as you type. It runs the whole plan with the change, so a bill's due day and the cushion count (a bill due between two paydays can take its full amount from each pay period, not half). If a pay period would go below zero it says how short, how much of that was already short, and what would cover it: saving less a month, or lowering a per-paycheck budget, by exactly how much. Savings and take-home pay save as you type, so they compare with the amount when you opened the page and offer to put it back.

## Autopay or manual

Each bill can be marked **Autopay** or **Manual** under Payment method when you add or edit it. The Bills list then shows a small green **A** or gold **M** under the amount (beside "×5 this month" when a bill has that line). Bills you haven't marked show nothing. On Home, **Coming up** shows the same tags as the Bills list: the payment account, a green **A** or a gold **M**, each whenever it's set, and nothing when neither is. It's a label only: totals, the Bills transfer and due dates don't change.

### Payment account

Below Payment method, a bill can also be labeled with the account it's paid from: **Credit Card (CC)**, **Bills Account (BA)** or **Regma Checking (RC)** to start. It's optional, and tapping the selected account again clears it. The short form shows in muted text before the A or M, like **CC · A** (just **CC** or just **A** when only one is set). Coming up on Home shows the same tags, like **RC · M**, **CC · A**, just **BA** or just **A**. Rename accounts, change their short forms (up to 4 characters), add or remove them in **Settings › Payment accounts**; removing one clears it from the bills that used it. Like the payment method, it's a label only, saved with your data, backups and cloud sync, and bill names are never changed.

## Variable bills

For a bill whose amount changes (electric, water), set **Amount type** to **Variable** when you add or edit it (existing bills are Fixed). Its amount becomes the usual amount for every due date. When a bill comes in, open that due date (on the Timeline or Home) and tap **Update this bill amount**: only that payment changes, at any upcoming due date however far away, and the Bills move, spending money, Unassigned, balances and warnings all follow, with a live preview before you save. The usual amount, other due dates and past months don't change. Update it again or tap **Use $…** to go back to the usual amount; the bill's editor lists the upcoming dates with their own amount, and saving the bill as Fixed drops them. Payment method, payment account and how it repeats stay as they are, and everything is saved, synced and backed up with your data.

## When an amount changes

Change the amount of a bill, budget, repeating extra income, your paycheck or the monthly savings, and the app asks when it starts:

- **From the next one on**: the new amount starts with the next payment, payday or month (the date is shown), and everything before it keeps the old amount.
- **It was always this**: the old amount was a mistake, so the past is corrected too (back to the last time it really changed).

Both paydays in a month move the same amount to Bills. So once a month's first payday has passed, that month's moves stay what they were, and the difference is added (or comes back) on the 1st of the next month. The preview says so before you save. If the Bills account would dip under your cushion before then, Home asks you to add the money now. Pausing a bill works the same way.

A price your bank charged (**Change to $…** under Plan › Bills, or **The price went up** in the review) starts with the first charge at that price. **Earlier amounts** in the editor lists what it was before; removing one means the newer amount counts for that time too. Amounts changed before this was added can't be recovered.

## Pausing a bill

For a subscription you've paused, open the bill (Plan › Bills) and turn on **Pause this bill**. Pick the day it starts again, or leave that empty until you know. No payments are planned while it's paused, so the Bills moves go down for those months (both paydays in a month still move the same amount), and the payments come back on their own from the day you picked. Months before the pause, and moves that already happened, don't change.

## Paid early, late or a different amount

**Extra income** (Plan › Income) is added to the paycheck of the pay period it lands in, as before, and the Payday breakdown still shows it as one **Extra income** line. The Timeline also lists each one on the date received (one that arrives before a month's first payday says which paycheck it's counted with; one set to every payday says so). A one-time income saved without a date isn't given one: it says **No date yet** under Plan › Income, isn't counted until you pick the date received, and then appears on that day.

When a paycheck comes on a different day or in a different amount just once, tap **Different day or amount?** on Home's payday card (or the payday on the Timeline), or **Paid early? Start the new pay period today** on Spending (shown the last couple of days of a pay period). Pick the day the money came and how much; a live preview shows what it does to Unassigned. That paycheck then counts that way everywhere: its pay period (so a purchase that day lands in the new period), per-paycheck budgets, and the Bills and Savings moves (a different amount changes that pay period's spending money). The usual schedule and amount don't change, and either can be put back any time (Plan › Income lists these one-time changes).

## Bill Optimization

**Plan › Bill Optimization** answers one question first: should any due date change?

- **The gain comes first, in big numbers.** When a change helps, the top card shows how much more Unassigned you'd keep per paycheck on average over the next 12 or 24 months (and the most on one paycheck), with a simple before-and-after for **Average Unassigned** and **Lowest Unassigned** on one shared scale (a hollow ring for now, a filled dot for after, values printed beside them) and whether fewer paychecks fall under your Safety net. It says plainly that this isn't new income: it's your own money reaching you at payday instead of being returned from Bills later. When nothing is worth changing it says **No changes needed**, with your Lowest and Average Unassigned.
- **One recommendation, as a compact card.** It shows what to change ("15th → 2nd", the first payment on the new day, the other days that work), what it takes ("1 call · nothing set aside"), and the trade-offs in a few short lines: the estimated switching cost (loan interest while a payment moves), a cheaper payday alternative if there is one, asking about fees, and waiting for the company to confirm. **Details** opens the full sheet.
- **The most beneficial, then the most practical.** The reserve, the date changes and the changes with a smaller reserve compete on the result first. Options within $10 a paycheck of the best count as equally good; of those, the one with the fewest steps wins (each call, and turning on a reserve, is a step), then the least money set aside, then the lowest switching cost. Others that do as well are shown under **Other ways to get the same result**, each with its steps on one line; the rest are under **More options**.
- **A buffer after payday.** When several days work equally well, it suggests one that isn't on a payday or the day after (in any month), and offers the payday day beside it with what it would save ("The 29th works too and saves about $12 of interest, but it's on or right after a payday").
- **A reserve is set aside, not spent.** A **smoothing reserve** is your money kept in the Bills account. It pays bills that come due before their paycheck and refills by month end, so each paycheck sends an even share. The card says where it comes from on the 1st it starts (from the money Bills returns that day, plus anything moved in), and the checks keep that separate from shortfalls: setting aside the reserve isn't a bill, a cost or money lost. It's also under **Plan › Safety net**; set it to $0 to stop and it comes back on the next 1st.
- **12 and 24 months.** The Plan tile checks both. When only the 24-month view finds a change (say, a bill or a loan's last payments in the second year), it shows the gain with **Long-term improvement available, from …** and opens the 24-month view. The 12-month page says the same in one line with **See 24 months**, and a suggestion that starts later says **Starts with your … paycheck**. It says **No changes needed** only when neither finds one.
- **How sure it is.** A chip says **Best possible** (every combination of useful changes was checked, or the result reaches a proven upper bound), **Within $X of best** (when small changes are left out) or **Best found** (too many combinations to check them all). It also says when your limits hold it back: a bill marked as fixed or limited to some days, or a payment due within a week that can't switch in time.
- **Only changes worth it.** Changes are left out only when, all together, they'd add less than $10 a paycheck (on your Lowest Unassigned and on average) and wouldn't get a paycheck above your Safety net or avoid adding money to Bills. The left-out ones are under **More options** as "Every helpful change".
- **Details stay folded until you open them**, on the page and in each sheet: **Before and after** (Available to spend, Average and Lowest Unassigned, Under your Safety net, Average change between paychecks, Unassigned over 12 or 24 months, Extra money returned from Bills, Total Unassigned including returned money, Transfer to Bills, Average Bills account balance, Estimated switching cost), **How your bills fall** (the next four paychecks and why the transfer goes up), **Due dates you can change**, **How this works**, and in a recommendation's sheet: each paycheck, the checks, where the money comes from, the switch details and how sure the result is.
- **Your funding model stays.** Both paychecks in a month always send the same amount to Bills, and months can still differ, as before. Suggestions change only due dates (or the optional reserve), which changes how much that equal amount is, never its equality.
- **How it searches.** Each month every payday sends the same amount: an even share of the bills from the month's first payday up to next month's, unless bills due before the next paycheck need more. Then the extra waits in Bills until the 1st. For each bill and loan that can move it works out every allowed day (the 29th–31st fall on the last day of shorter months) across every month, groups days that act the same, and sets aside options that can never do better than another (a payment later in its pay cycle and no bigger never hurts a paycheck). It then checks every combination of what's left when that's practical (up to 8,192), or builds the answer change by change, with pairs of changes when no single one helps, for bigger problems; either way it compares the result with a proven upper bound. There's no limit on the number of changes. It ranks results: nothing extra to add to Bills; the highest Lowest Unassigned; the fewest paychecks under your Safety net; then the next-lowest paychecks raised in turn; then less money sent early only to be returned on the 1st; then fewer changes, days with a buffer after payday, less loan interest and smaller moves. Better dates never create money; the only real gains or costs are loan interest while switching (counted exactly for a loan with daily interest) and any fee.
- **Switching.** The first payment at least a week away moves to the new day in the same pay cycle, so every cycle still pays it exactly once. A payment due sooner isn't moved (most companies need notice), but if moving it would help it says so, and you can enter the real dates when you confirm. Each suggestion is checked against the plan for double or missed payments, shortfalls and dips under the cushion.
- **Your limits.** Under **Due dates you can change**, mark a bill or loan as fixed, or allow only some days (for example the 1st–28th if the company doesn't offer the 29th–31st). Any day is allowed unless you say otherwise. Weekly and other bills that don't repeat monthly stay put.
- **Nothing changes on its own.** Once the company confirms a new date, tap **I changed it**, enter the dates they gave you, check the before-and-after and confirm to save. The plan keeps the old day until the switch and the new day after it, so past months stay right, and a variable bill's one-time amounts move with their payments. Switches still to come are listed at the top with Undo, and saving a new schedule for the bill in its editor replaces one.

## Loans update themselves

Each loan's payment is planned as a bill on its due day. With automatic payments on (the default), the balance drops on each due date as if the scheduled payment went through, so there's nothing to log month to month. Log a payment only when it's extra or different:

- An **extra** payment lowers the balance and leaves the schedule alone.
- A payment **instead of** a scheduled one replaces it (and undoes the automatic one if it was already applied).
- Editing or deleting a payment moves the balance by that payment only, so a balance you typed in from your lender stays put.

If a loan's last logged payment is months old (common right after importing), the loan asks whether those payments were made and can record them for you, or you can type the balance your lender shows.

## Cloud sync

Chrome can delete a site's storage when the phone runs low on space. With **Plan › Cloud sync** turned on, that no longer loses anything:

- You pick a **sync name** and **sync password** once, and let Chrome's password manager save them.
- A few seconds after every change the app uploads an encrypted copy. It also checks for a newer copy when it opens, when you come back to it, and every few minutes, so a phone and a computer stay in step.
- If the app's storage is wiped (or on a new phone), the app opens empty and restores itself using the password Chrome saved. If Chrome can't hand it over silently, tap **Restore from the cloud** on the Welcome screen.
- The cloud keeps every version from the last day and one a day for 30 days (**Earlier versions**).
- If this device and the cloud copy both changed since they last matched, the app asks which one to keep. An empty or sample-data app never uploads over a real copy.

**Privacy.** The password never leaves the device. PBKDF2 (600,000 rounds) turns the name and password into an AES-GCM key (data is gzipped, then encrypted on the device), an access token the server stores only as a hash, and a key for a checksum that lets two copies be compared without decrypting them. The Worker stores ciphertext only. Forgetting the password means the cloud copy can't be opened by anyone. The code is in `src/sync/` (app) and `worker/` (server).

### Running the sync server

`worker/` is a Cloudflare Worker named `bills-sync`. Each sync name is a SQLite-backed Durable Object, which works on the free plan and needs nothing created by hand. It deploys from this repository through **Cloudflare Workers Builds**:

| Setting | Value |
|---|---|
| Worker name | `bills-sync` (must match `worker/wrangler.jsonc`) |
| Root directory | `worker` |
| Build command | `npm run build` (type-checks the Worker) |
| Deploy command | `npx wrangler deploy` |

To set it up: Cloudflare dashboard › **Workers & Pages** › **Create** › **Import a repository**, connect GitHub (only this repository), pick it and enter the settings above. After the first deploy, put the Worker's address (`https://bills-sync.<your-subdomain>.workers.dev`) in `DEPLOYED_URL` in `src/sync/config.ts`. Until it's set, the app hides every sync control. The Worker accepts browser calls only from the origins in `ALLOWED_ORIGINS` (`worker/wrangler.jsonc`) and from localhost.

Local development: `cd worker && npm install && npm run dev` starts it at `http://127.0.0.1:8787`, then start the app with `VITE_SYNC_URL=http://127.0.0.1:8787` (for example in `.env.development.local`). `npm run smoke` in `worker/` runs end-to-end checks against the running Worker.

## Changes from v117

The engine keeps v117's numbers exactly when these fixes are off (`NO_FIXES`, used by the parity tests). The app runs with all of them on:

- **Loans stop after payoff.** v117 kept scheduling the payment after a loan was paid off and never shortened the last one.
- **Savings add up to the goal.** In months with three paydays v117 lost a cent; the last payday now takes the remainder.
- **Withdrawals count the same everywhere.** Recurring savings withdrawals are counted in the savings projection the same way as in the ledger.
- **Month boundaries are visible.** When a month needs less in the Bills account than the last one left, the Timeline shows the extra you can move out (or the amount to add) instead of silently jumping.

## Moving from v117

In v117 tap **Export JSON**, then in this app open **Plan › Backup & import** (or the Welcome screen) and import that file. You'll see a preview before anything is saved, and the import can be undone. Files exported while v117's projected mode was on are recovered to your real numbers.

## Development

```bash
npm install      # uses legacy peer resolution (.npmrc)
npm run dev      # local dev server
npm test         # engine, importer, loan, view-model and sync tests
npm run build    # type-check and production build into dist/
```

`scripts/v117-golden.mjs` runs the real v117 HTML in a headless browser with a frozen clock and writes its numbers for a given export, so the parity tests can compare against them: `PARITY_DIR=<folder> npm test`, where the folder holds `NAME.json` (the export) and `NAME.golden.json`. Keep personal exports out of the repository; `.gitignore` already excludes the usual file names and `local/`.

Icons are generated with `node scripts/make-icons.mjs` (needs Playwright's Chromium).

## Deployment

`.github/workflows/deploy.yml` builds, tests and publishes `dist/` to GitHub Pages on every push. The sync server deploys separately through Cloudflare Workers Builds (see **Running the sync server**). One-time setup in the repository: **Settings › Pages › Build and deployment › Source: GitHub Actions**, then re-run the latest workflow (or push again). The site is served at `https://bill6006.github.io/Bills-App/`.
