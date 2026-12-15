#!/usr/bin/env bun
/**
 * Regression tests for check-record evidence validation.
 *
 * 1) Empty pointer -62 with 62 never answered → error.
 * 2) Fit-ins must never count as fills: after 534=r4+…, 62 stays empty,
 *    so 461=b4-12-62-71 still errors on pointer 62.
 * 3) Minute timestamps in move lines parse (1'00"56).
 */
import { mkdtempSync, writeFileSync, rmSync } from 'fs'
import { join } from 'path'
import { tmpdir } from 'os'
import { spawnSync } from 'child_process'

const SCRIPT = join(import.meta.dir, 'check-record.ts')
const PUZZLE = '000509708000306100000001065070000509060000020904000070180900000002108000607403000'
const FINAL = 'caf5b97d8gde3h61ibhbigd1c65b7hfcd5a9e6ahigd2c9c4baeh7f18c9gbfedde21f8icg6i74e3bha'

function runCheck(body: string): { status: number; out: string } {
  const dir = mkdtempSync(join(tmpdir(), 'check-record-'))
  const path = join(dir, PUZZLE)
  writeFileSync(path, body)
  const result = spawnSync('bun', ['run', SCRIPT, path], { encoding: 'utf8' })
  rmSync(dir, { recursive: true, force: true })
  return {
    status: result.status ?? 1,
    out: `${result.stdout ?? ''}${result.stderr ?? ''}`,
  }
}

let failed = false

// --- 1) Empty pointer with 62 never answered ---
{
  const body = `2 numbers, 2 touches in 1"00 by TouchSudoku
${PUZZLE}
1: 136=b1-26-38-45-77 # 1T0"50: 13b1
2: 461=b4-12-62-71 # 1T1"00: 46b4
${FINAL}
`
  const { status, out } = runCheck(body)
  if (status === 0 || !/pointer cell 62 is empty/i.test(out)) {
    console.error('FAIL: expected empty-pointer error for -62')
    console.error(out)
    failed = true
  } else {
    console.log('ok: empty pointer -62 rejected')
  }
}

// --- 2) Fit-in must NOT fill 62; later -62 still empty ---
{
  const body = `53 numbers, 92 touches in 35"67 by TouchSudoku
${PUZZLE}
1: 136=b1-26-38-45-77 # 5T2"92: 13b1,26,38,45,77
2: 516=c4-26-45-(b6-38-45) # 2T3"93: 51c4,62b6
3: 559=b5-23-47-63-81 # 5T5"71: 55b5,23,47,63,81
4: 121=b1-29-34-71 # 4T6"12: 12b1,29,34,71
5: 534=r4+(c8+(33+72+86)+(34+71+84))-49-(b2-87) # 11T7"08: 61r4,38c8,33,72,86,34,71,84,49,29b2,87
6: 461=b4-12-62-71 # 2T9"00: 46b4,12
${FINAL}
`
  const { status, out } = runCheck(body)
  if (status === 0 || !/pointer cell 62 is empty/i.test(out)) {
    console.error('FAIL: fit-in must not fill 62; expected empty-pointer on move 6')
    console.error(out)
    failed = true
  } else {
    console.log('ok: fit-in does not fill 62; empty -62 rejected')
  }
}

// --- 3) Minute timestamp move lines parse ---
{
  const body = `1 numbers, 1 touches in 1'00"00 by TouchSudoku
${'0'.repeat(81)}
1: 111=b1 # 1T1'00"00: 11b1
${'1'.repeat(81)}
`
  // Only care that move line format is accepted (not "does not match expected format")
  const { out } = runCheck(body)
  if (/does not match expected format/i.test(out)) {
    console.error('FAIL: minute timestamp move line not parsed')
    console.error(out)
    failed = true
  } else {
    console.log('ok: minute timestamp move lines parse')
  }
}

process.exit(failed ? 1 : 0)
