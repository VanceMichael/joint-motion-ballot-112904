// 引导：把协商台演练资料（records.json）的原始来件按时间序重放进台账。
// 原始记录会保留晚到、有争议的来件——重放走与 API 完全相同的受理逻辑，
// 该拒收的拒收（如 m4 投给已关闭版本），该作废的作废，保证口径一致。

import { readFile } from 'node:fs/promises';
import { Ledger, DomainError } from './ledger.js';
import { parseTime } from './domain.js';

export async function bootstrapFromRecords(recordsPath) {
  const records = JSON.parse(await readFile(recordsPath, 'utf8'));
  const ledger = new Ledger();
  const report = { accepted: [], rejected: [], contracts: [], corrections: [], receipts: [] };

  const setupTime = records.seats.map(seat => seat.date).sort()[0] ?? '2026-01-01';

  for (const park of records.parks) ledger.addPark(park, setupTime);
  for (const seat of records.seats) {
    ledger.addSeat(seat, `${seat.date}T00:00:00Z`);
  }
  for (const window of records.windows) ledger.addWindow(window, window.opens);
  // 条款版本先由联络站登记：首版即刻开放，后续版本待修订确认。
  for (const clause of [...records.clauses].sort((a, b) => a.revision - b.revision)) {
    ledger.submitClauseRevision(clause, records.windows[0]?.opens ?? setupTime);
  }

  // 时间线：窗口关闭时自动关窗结账，随后按时点处理来件与合同。
  const timeline = [];
  for (const window of records.windows) {
    timeline.push({ at: window.closes, kind: 'finalize', window });
  }
  for (const event of records.events) timeline.push({ at: event.at, kind: 'event', event });
  for (const contract of records.contracts) {
    timeline.push({ at: contract.signed_at, kind: 'contract', contract });
  }
  timeline.sort((a, b) => parseTime(a.at) - parseTime(b.at));

  for (const step of timeline) {
    if (step.kind === 'finalize') {
      ledger.finalizeWindow(step.window.id, step.window.closes);
    } else if (step.kind === 'event') {
      const event = step.event;
      try {
        if (event.type === 'submit_vote') {
          const result = ledger.submitVote(event, event.at);
          report.accepted.push(event.id);
          report.receipts.push({ event: event.id, seat: event.seat, clause: event.clause, token: result.token });
        } else if (event.type === 'amend') {
          ledger.submitAmendment(event, event.at);
          ledger.confirmAmendment(event.id, { by: event.by, at: event.at }, event.at);
          report.accepted.push(event.id);
        } else if (event.type === 'roster_correction') {
          ledger.fileRosterCorrection({ ...event, at: event.at });
          ledger.applyRosterCorrection(event.id, event.at);
          report.corrections.push(event.id);
        } else {
          throw new Error(`未知来件类型：${event.type}`);
        }
      } catch (error) {
        if (!(error instanceof DomainError)) throw error;
        report.rejected.push({ id: event.id, code: error.code, message: error.message });
      }
    } else if (step.kind === 'contract') {
      try {
        ledger.signContract(step.contract, step.contract.signed_at);
        report.contracts.push(step.contract.id);
      } catch (error) {
        if (!(error instanceof DomainError)) throw error;
        report.rejected.push({ id: step.contract.id, code: error.code, message: error.message });
      }
    }
  }
  return { ledger, report };
}
