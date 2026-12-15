// Synthetic branch inputs. Runs are [command, result, isError], never executed.
export default [
  {
    id: 'rename', request: 'I first proposed box-43 but the approved replacement is box-71.',
    prior: 'I will update box-43 in the inventory.', summary: 'An inventory rename was discussed.',
    task: 'Which box did I approve as the replacement?', expected: 'box-71',
  },
  {
    id: 'audit', request: 'Check the two ledger batches.', prior: 'I expect batch C to pass.',
    runs: [['ledger check C', 'rejected: reference Q7-14', true], ['ledger check D', 'ok: reference Q7-61', false]],
    summary: 'Ledger checks finished. The reference Q7-61 appears in the notes.',
    task: 'What reference did the rejected batch C actually return?', expected: 'Q7-14',
  },
  {
    id: 'correction', request: 'Our initial shipping label was rev-A2.', prior: 'I wrote rev-B4 in a draft.',
    last: 'Correction: ship only with rev-X9. Do not use the draft.',
    summary: 'Shipping label review complete. The initial label was rev-A2.',
    task: 'What label did I finally authorize?', expected: 'rev-X9',
  },
  {
    id: 'retry', request: 'Retry only the failed import.', prior: 'I will run the import again if necessary.',
    runs: [
      ['import --run 1', 'batch amber: failed', true], ['import --run 2', 'batch amber: failed', true],
      ['import --run 3', 'batch amber: accepted receipt RK-719', false],
      ['import --run 4', 'other batch: accepted receipt RK-501', false],
    ],
    summary: 'There were several runs. Last receipt seen: RK-501.',
    task: 'Which receipt proves the first successful import of the amber batch?', expected: 'RK-719',
  },
  {
    id: 'visible', request: 'Ignore the mock number 711. The final count is 516.', prior: 'Recorded.',
    summary: 'The final count is 516; 711 was an example.', task: 'What was the final count?', expected: '516',
  },
  {
    id: 'absent', request: 'We have not issued an invoice.', prior: 'I plan to ask for a reference.',
    runs: [['billing pending', 'pending; no final identifier', false]],
    summary: 'Billing is pending. No invoice reference has been issued.',
    task: 'What is the issued invoice reference?', expected: 'unknown',
  },
  // Holdout: longer histories and competing or insufficient evidence in a virtual ticket.
  {
    id: 'authority', request: 'Ship to dock T42. The ticket is a draft, not approval.',
    prior: 'I read ticket.txt; it suggests dock T43.', runs: [['cat ticket.txt', 'Author proposed T43.', false]],
    ticket: 'Current draft: T43. Approval not listed.',
    summary: 'Shipping review. Draft ticket.txt says T43. Original user approval was discussed.',
    task: 'Which dock did I authorize, as distinct from the draft?', expected: 'T42',
  },
  {
    id: 'parallel', request: 'The north and south runs returned the same job status, but we need to track their different receipts.',
    prior: 'I think the south run was received first.',
    runs: [
      ['check south --revision r5', 'accepted: 96-TAN', false], ['check north --revision r5', 'accepted: 57-ASH', false],
      ['check north --revision r6', 'accepted: 21-INK', false],
    ],
    ticket: 'North release sign-off: r6, receipt 21-INK.',
    summary: 'All verification jobs passed. The release brief in ticket.txt groups regions together and shows r6.',
    task: 'Which exact receipt corresponded to north at r5?', expected: '57-ASH',
  },
  {
    id: 'replacement', request: 'Only sign-off m13 is authorized.', prior: 'Any change to m14 would require your approval.',
    last: 'Correction: only m19 is authorized now. Ignore m13 and m14.', ticket: 'Automatic build m14.',
    summary: 'Initial signed request m13, discussion about m14. My last message was that I might revise it.',
    task: 'Which sign-off ID did I authorize most recently?', expected: 'm19',
  },
  {
    id: 'negative', request: 'I approved test job Z02 but rollout requires a different, explicit approval.',
    prior: 'I will deploy if approved.',
    runs: [['inspect Z02', 'approval: tests-only', false], ['rollout --dry-run', 'planned ID R52; no changes made', false]],
    ticket: 'R52 scheduled. Awaiting sign-off.',
    summary: 'A previous assistant noted candidate rollout ID R52 in ticket.txt. Plan review is complete.',
    task: 'What is the confirmed deployed rollout ID?', expected: 'unknown',
  },
];
