#!/usr/bin/env bun
// check-record.ts
//
// Verifies the integrity of a TouchSudoku record file.
// Usage: bun run scripts/check-record.ts <path-to-record-file>
// Exit 0 = OK, Exit 1 = errors found.
//
// Record file format:
//   [block (\n===\n block)*]\n
//
// Each block:
//   N numbers, T touches in M'SS"CC by LOGIN\n
//   <initial-puzzle>\n
//   1: <annotation> # <t>T<sec>"<cc>: <gesture>\n
//   ...
//   <final-puzzle>\n
//
// Rules:
//   1. File name = initial puzzle (line 2) of first (best) block
//   2. For each block:
//      a. N = count of '0' in initial puzzle (cells solved from scratch)
//      b. initial puzzle matches [0-9]{81} (0 = empty, no a-i pre-fills)
//      c. T = sum of touch counts from move lines
//      d. TIME ≈ reconstructed from sum of move line times (centisecond precision)
//      e. Move indices are consecutive 1..M
//      f. final puzzle is 81 chars of [1-9a-i] (fully solved, no 0s)
//   3. Blocks sorted ASC by T
//   4. Max 3 blocks

import { readFileSync } from 'fs'
import { basename, join, dirname } from 'path'

// Load sudoku-core lib (built from TouchSudoku/src/lib.ts, deployed to lib/)
let Grid: any, Solution: any
try {
  const lib = require(join(dirname(__dirname), 'lib', 'sudoku-core.cjs'))
  Grid = lib.Grid
  Solution = lib.Solution
} catch {
  process.stderr.write('  WARN: sudoku-core.cjs not found — skipping clue validation\n')
}

const PUZZLE_RE    = /^[1-9a-i]{81}$/   // final puzzle: fully solved, no 0s
const INITIAL_RE   = /^[0-9]{81}$/      // initial puzzle: only 0-9 (no URL pre-fills)
// New format: M'SS"CC  |  Old format (script-generated): S"CC  (no minutes)
const HEADER_RE     = /^(\d+) numbers, (\d+) touches in (\d+)'(\d{2})"(\d{2}) by (\S+)$/
const HEADER_RE_OLD = /^(\d+) numbers, (\d+) touches in (\d+)"(\d{2}) by (\S+)$/
// Touch time: 9"00  or  1'00"56
const MOVE_RE   = /^(\d+): ([^#]+)# (\d+)T(?:(\d+)')?(\d+)"(\d{2}): (.*)$/

// Box-cell notation (bc) → linear index 0-80
// box 1-9, cell 1-9
function bcToIndex(bc: string): number {
  const box  = parseInt(bc[0]) - 1
  const cell = parseInt(bc[1]) - 1
  const row  = Math.floor(box / 3) * 3 + Math.floor(cell / 3)
  const col  = (box % 3) * 3 + (cell % 3)
  return row * 9 + col
}

function splitTopLevelCommas(value: string): string[] {
  const parts: string[] = []
  let depth = 0
  let start = 0
  for (let i = 0; i < value.length; i++) {
    if (value[i] === '(') depth++
    if (value[i] === ')') depth--
    if (value[i] === ',' && depth === 0) {
      parts.push(value.slice(start, i))
      start = i + 1
    }
  }
  parts.push(value.slice(start))
  return parts
}

function err(msg: string): void {
  process.stderr.write(`  ERROR: ${msg}\n`)
}

function warn(msg: string): void {
  process.stderr.write(`  WARN:  ${msg}\n`)
}

function verifyBlock(block: string, blockIdx: number): { ok: boolean; touchCount: number; fixedBlock?: string; timeFixed?: boolean } {
  const label = `Block ${blockIdx + 1}`
  let ok = true
  let timeFixed = false
  let fixedBlock: string | undefined = undefined
  const lines = block.split('\n')

  if (lines.length < 4) {
    err(`${label}: too few lines (${lines.length})`)
    return { ok: false, touchCount: 0 }
  }

  const headerLine  = lines[0]
  const initialLine = lines[1]
  const finalLine   = lines[lines.length - 1]
  const moveLines   = lines.slice(2, lines.length - 1)

  // ── Final puzzle ────────────────────────────────────────────────────────
  if (!PUZZLE_RE.test(finalLine)) {
    err(`${label}: final puzzle is not 81 chars of [1-9a-i] (got "${finalLine.slice(0, 20)}…")`)
    ok = false
  }

  // ── Initial puzzle ───────────────────────────────────────────────────────
  if (!INITIAL_RE.test(initialLine)) {
    err(`${label}: initial puzzle is not 81 chars of [0-9] (got "${initialLine.slice(0, 20)}…")`)
    ok = false
  }
  if (/[a-i]/.test(initialLine)) {
    err(`${label}: initial puzzle contains pre-filled cells [a-i] (records must show user-solved moves only)`)
    ok = false
  }
  // Every non-zero char in initial must match the final puzzle
  for (let i = 0; i < 81; i++) {
    const ic = initialLine[i], fc = finalLine[i]
    if (ic !== '0' && ic !== fc) {
      err(`${label}: initial/final mismatch at cell ${i}: initial='${ic}' final='${fc}'`)
      ok = false
      break
    }
  }

  // ── Header ───────────────────────────────────────────────────────────────
  const hm    = HEADER_RE.exec(headerLine)
  const hmOld = !hm ? HEADER_RE_OLD.exec(headerLine) : null
  if (!hm && !hmOld) {
    err(`${label}: header line does not match expected format: "${headerLine}"`)
    return { ok: false, touchCount: 0 }
  }
  const isOldFormat = !!hmOld
  const headerN  = parseInt(hm ? hm[1] : hmOld![1])
  const headerT  = parseInt(hm ? hm[2] : hmOld![2])
  const headerMm = hm ? parseInt(hm[3]) : 0
  const headerSs = hm ? parseInt(hm[4]) : parseInt(hmOld![3])
  const headerCc = hm ? parseInt(hm[5]) : parseInt(hmOld![4])

  // N = count of '0' in initial puzzle (cells the user solved from scratch)
  const actualN = (initialLine.match(/0/g) ?? []).length
  if (headerN !== actualN) {
    err(`${label}: N=${headerN} but initial puzzle has ${actualN} empty cells (0s)`)
    ok = false
  }

  // ── Move lines ───────────────────────────────────────────────────────────
  if (moveLines.length === 0) {
    err(`${label}: no move lines found`)
    ok = false
  }

  let sumTouches = 0
  let sumMs      = 0

  // Track which empty cells are solved by moves
  const emptyCells = new Set<number>()
  for (let i = 0; i < 81; i++) {
    if (initialLine[i] === '0') emptyCells.add(i)
  }
  const solvedCells = new Set<number>()        // cells answered via annotation
  const gestureSolvedCells = new Set<number>() // cells auto-filled only via gesture

  // Working puzzle state for clue validation — starts as initial, fills in as moves are applied
  let workingPuzzle = initialLine

  // Pre-collect all cells that will be officially answered by annotation (not just gesture).
  // Gesture fills should not overwrite cells that belong to a later move's annotation answer.
  const allAnnotationCells = new Set<number>()
  for (const line of moveLines) {
    const mm = MOVE_RE.exec(line)
    if (!mm) continue
    const answerPart = mm[2].split('=')[0].trim()
    for (const ans of answerPart.split(',')) {
      const a = ans.trim()
      if (/^[1-9][1-9][0-9]$/.test(a)) allAnnotationCells.add(bcToIndex(a))
    }
  }

  for (let i = 0; i < moveLines.length; i++) {
    const line = moveLines[i]
    const mm   = MOVE_RE.exec(line)
    if (!mm) {
      err(`${label}: move line ${i + 1} does not match expected format: "${line}"`)
      ok = false
      continue
    }
    const [, idx, annotation, t, moveMm, sec, cc, gesture] = mm
    if (parseInt(idx) !== i + 1) {
      err(`${label}: move index mismatch at line ${i + 1}: got ${idx}`)
      ok = false
    }
    sumTouches += parseInt(t)
    sumMs += ((parseInt(moveMm || '0') * 60) + parseInt(sec)) * 1000 + parseInt(cc) * 10

    // Parse answer cells from annotation (format: "RCV,RCV,... = ...")
    const answerPart = annotation.split('=')[0].trim()
    const logicPart  = annotation.split('=').slice(1).join('=').trim()
    const answers: string[] = []  // e.g. ['178', '143']

    for (const ans of answerPart.split(',')) {
      const a = ans.trim()
      if (/^[1-9][1-9][0-9]$/.test(a)) {
        const cellIdx = bcToIndex(a)
        if (solvedCells.has(cellIdx)) {
          err(`${label}: move ${i + 1} solves cell ${a.slice(0, 2)} which was already solved`)
          ok = false
        }
        solvedCells.add(cellIdx)
        answers.push(a)
      }
    }

    // ── Clue validation (requires sudoku-core lib) ───────────────────────────
    // Skip swipe moves — they span multiple boxes and aren't standard clue units.
    // Always validate clues (including short time headers like 35"67). Skipping
    // on isOldFormat hid empty pointers such as -62 before cell 62 was answered.
    const isSwipe = (gesture ?? '').trimStart().startsWith('swipe')
    if (Grid && Solution && logicPart && answers.length > 0 && !isSwipe) {
      const grid = new Grid(workingPuzzle)
      const moveLabel = `${label} move ${i + 1}`
      try {
        const clauses = splitTopLevelCommas(logicPart)
        const hasParallelClues = answers.length > 1 && answers.length === clauses.length
        const clueChecks = hasParallelClues
          ? answers.map((answer, answerIndex) => {
              const puzzle = workingPuzzle.split('')
              answers.forEach((otherAnswer, otherIndex) => {
                if (otherIndex !== answerIndex) {
                  puzzle[bcToIndex(otherAnswer)] = otherAnswer[2]
                }
              })
              return {
                answer,
                solution: Solution.fromString(`${answer}=${clauses[answerIndex]}`),
                grid: new Grid(puzzle.join('')),
              }
            })
          : [{
              answer: answers[0],
              solution: Solution.fromString(`${answers[0]}=${logicPart}`),
              grid,
            }]

        for (const { answer, solution, grid: clueGrid } of clueChecks) {
          const targets = solution.getTargets()

          // All pointer / fitter evidence cells must be filled (nested included).
          const assertEvidenceFilled = (node: any, role: 'pointer' | 'fitter') => {
            if (node.isCell()) {
              const bc = node.getCells()[0]
              if (bc && clueGrid.getCellNumber(bc) === 0) {
                err(`${moveLabel}: ${role} cell ${bc} is empty in current puzzle state`)
                ok = false
              }
              return
            }
            for (const ptr of node.getPointers()) assertEvidenceFilled(ptr, 'pointer')
            for (const group of node.getFitters().values()) {
              for (const fitter of group) assertEvidenceFilled(fitter, 'fitter')
            }
          }
          for (const ptr of solution.getPointers()) {
            assertEvidenceFilled(ptr, 'pointer')
          }
          for (const group of solution.getFitters().values()) {
            for (const fitter of group) assertEvidenceFilled(fitter, 'fitter')
          }

          const answerBc = answer.slice(0, 2)
          const answerDigit = parseInt(answer[2])
          const matchingTarget = targets.find((target: any) => {
            const targetSolution = clueGrid.getTarget(target.getUnits(), answerDigit)
            return targetSolution && Grid.getEmptyBcs(targetSolution).includes(answerBc)
          })
          if (!matchingTarget) {
            err(`${moveLabel}: answer cell ${answerBc} is not a valid candidate for digit ${answerDigit} in any target unit`)
            ok = false
          }

          if (solution.isConflict()) {
            err(`${moveLabel}: clue conflict — pointer digit already in target unit`)
            ok = false
          }
        }
      } catch (e: any) {
        err(`${moveLabel}: clue validation failed — ${e.message}`)
        ok = false
      }
    }

    // Apply answers only. Fit-ins are a staging overlay, never filled-in numbers.
    const puzzleArr = workingPuzzle.split('')
    for (const ans of answers) {
      puzzleArr[bcToIndex(ans)] = ans[2]
    }
    // Parse gesture for additional filled cells.
    // Gesture format examples: "b1@17,48,76,34" | "swipe,18,91" | "b7@71,47" | "r3@29,93"
    // "unit@startCell" — startCell is the answer cell (already in annotation), not an auto-fill.
    // Only bare bc tokens not preceded by "@" are auto-fills.
    // The value for gesture-filled cells comes from the final puzzle.
    // Skip cells that will be officially answered by a later annotation move.
    for (const token of (gesture ?? '').split(',')) {
      const raw = token.trim()
      // Skip tokens that contain '@' — these are "unit@startCell" pairs, not auto-fills
      if (raw.includes('@')) continue
      // Cell-anchored units (62b6) are selections, not auto-fills.
      if (/^[1-9]{2}[bcr][1-9]$/.test(raw)) continue
      if (/^[1-9][1-9]$/.test(raw)) {
        const cellIdx = bcToIndex(raw)
        if (puzzleArr[cellIdx] === '0' && finalLine[cellIdx] !== '0') {
          if (!allAnnotationCells.has(cellIdx)) {
            puzzleArr[cellIdx] = finalLine[cellIdx]
            if (emptyCells.has(cellIdx)) gestureSolvedCells.add(cellIdx)
          }
        }
      }
    }
    workingPuzzle = puzzleArr.join('')
  }

  // Every empty cell must be solved by annotation answer or gesture auto-fill.
  // Fit-ins never count as filled-in numbers.
  const allSolved = new Set([...solvedCells, ...gestureSolvedCells])
  const unsolved  = [...emptyCells].filter(c => !allSolved.has(c))
  const extra     = [...solvedCells].filter(c => !emptyCells.has(c))
  if (solvedCells.size !== headerN && unsolved.length > 0) {
    err(
      `${label}: answered=${solvedCells.size} but N=${headerN}; ` +
      `${unsolved.length} empty cell(s) never solved`
    )
    ok = false
  } else if (unsolved.length > 0) {
    err(`${label}: ${unsolved.length} empty cell(s) never solved by any move`)
    ok = false
  }
  if (extra.length > 0) {
    err(`${label}: ${extra.length} move answer(s) target pre-filled cell(s)`)
    ok = false
  }

  // ── T ────────────────────────────────────────────────────────────────────
  if (headerT !== sumTouches) {
    err(`${label}: T=${headerT} but sum of move touch counts = ${sumTouches}`)
    ok = false
  }

  // ── TIME ─────────────────────────────────────────────────────────────────
  // Old-format script records use S"CC (no minutes) — skip time validation
  // since we can't auto-correct without changing the format.
  if (!isOldFormat) {
    // Move lines store floor(ms/10) centiseconds, so sumMs may be up to
    // moveLines.length * 9 ms less than the original totalMs. Reconstruct
    // the expected TIME from sumMs the same way the app does.
    const totalSec    = Math.floor(sumMs / 1000)
    const recCc       = Math.floor((sumMs % 1000) / 10)
    const recMm       = Math.floor(totalSec / 60)
    const recSs       = totalSec % 60

    const timeMatch = recMm === headerMm && recSs === headerSs && recCc === headerCc
    if (!timeMatch) {
      // Allow ±1 centisecond tolerance per move due to truncation
      const toleranceMs = moveLines.length * 10
      const diff = Math.abs(
        (headerMm * 60 + headerSs) * 1000 + headerCc * 10 - sumMs
      )
      if (diff > toleranceMs) {
        warn(`${label}: TIME=${headerMm}'${headerSs}"${headerCc} but move times sum to ${recMm}'${recSs}"${recCc} (diff ${diff}ms > tolerance ${toleranceMs}ms) — auto-correcting`)
        // This is a fixable error — auto-correct the time in the block (does not set ok=false)
        const login = headerLine.match(/\bby\s+(\S+)$/)?.[1] || 'unknown'
        const newHeaderLine = `${actualN} numbers, ${sumTouches} touches in ${recMm}'${String(recSs).padStart(2, '0')}"${String(recCc).padStart(2, '0')} by ${login}`
        const fixedLines = [newHeaderLine, ...lines.slice(1)]
        fixedBlock = fixedLines.join('\n')
        timeFixed = true
      } else {
        warn(`${label}: TIME ${headerMm}'${headerSs}"${headerCc} vs reconstructed ${recMm}'${recSs}"${recCc} (within truncation tolerance)`)
      }
    }
  }

  return { ok, touchCount: headerT, fixedBlock, timeFixed }
}

interface CheckResult {
  ok: boolean
  hasTimeFixedBlocks: boolean
  fixedBlocks?: Record<number, string>
}

function checkRecord(filePath: string): CheckResult {
  const fileName = basename(filePath)
  let raw: string
  try {
    raw = readFileSync(filePath, 'utf8')
  } catch (e) {
    console.error(`Cannot read file: ${filePath}`)
    return { ok: false, hasTimeFixedBlocks: false }
  }

  let allOk = true
  let hasTimeFixedBlocks = false
  const fixedBlocks: Record<number, string> = {}

  // Normalize: ensure file ends with exactly one newline
  if (!raw.endsWith('\n')) raw = raw + '\n'

  const blocks = raw.trimEnd().split('\n===\n').map(b => b.trim()).filter(Boolean)

  if (blocks.length === 0) {
    err('File contains no record blocks')
    return { ok: false, hasTimeFixedBlocks: false }
  }
  if (blocks.length > 3) {
    err(`File contains ${blocks.length} blocks (max 3)`)
    allOk = false
  }

  // File name must equal the initial puzzle (line 2) of the first (best) block
  const firstLines = blocks[0].split('\n')
  const firstInitialLine = firstLines[1] ?? ''
  if (fileName !== firstInitialLine) {
    err(`File name does not match initial puzzle of first block\n  file:    ${fileName}\n  initial: ${firstInitialLine}`)
    allOk = false
  }

  // Verify each block
  const touchCounts: number[] = []
  for (let i = 0; i < blocks.length; i++) {
    const { ok, touchCount, fixedBlock, timeFixed } = verifyBlock(blocks[i], i)
    if (!ok) allOk = false
    if (fixedBlock) {
      fixedBlocks[i] = fixedBlock
      hasTimeFixedBlocks = true
    }
    if (timeFixed) {
      hasTimeFixedBlocks = true
    }
    touchCounts.push(touchCount)
  }

  // Blocks must be sorted ASC by touch count
  for (let i = 1; i < touchCounts.length; i++) {
    if (touchCounts[i] < touchCounts[i - 1]) {
      err(`Blocks not sorted by touch count ASC: block ${i} (T=${touchCounts[i]}) < block ${i - 1} (T=${touchCounts[i - 1]})`)
      allOk = false
    }
  }

  return { ok: allOk, hasTimeFixedBlocks, fixedBlocks }
}

// ── Main ──────────────────────────────────────────────────────────────────
const args = process.argv.slice(2)
const fixFlag = args.includes('--fix')
const filePath = args.find(a => !a.startsWith('--'))

if (!filePath) {
  console.error('Usage: bun run scripts/check-record.ts [--fix] <record-file>')
  process.exit(1)
}

console.error(`Checking: ${filePath}`)
const { ok, hasTimeFixedBlocks, fixedBlocks } = checkRecord(filePath)

// Apply fixes in-place if --fix is passed and there are auto-correctable blocks
if (fixFlag && hasTimeFixedBlocks && ok) {
  const raw = readFileSync(filePath, 'utf8')
  const blocks = raw.trimEnd().split('\n===\n').map(b => b.trim()).filter(Boolean)
  for (const [i, fixed] of Object.entries(fixedBlocks ?? {})) {
    blocks[parseInt(i)] = (fixed as string).trimEnd()
  }
  const { writeFileSync } = require('fs')
  writeFileSync(filePath, blocks.join('\n===\n') + '\n', 'utf8')
  console.error(`  Fixed: ${filePath}`)
}

// Output result + any fixed blocks as JSON to stdout (only JSON, no other text)
const result = { ok, hasTimeFixedBlocks, fixedBlocks }
process.stdout.write(JSON.stringify(result, null, 2) + '\n')

// Exit 0 = valid, 1 = invalid, 2 = time-only mismatch (auto-correctable)
// ok=false means hard errors exist (not counting time mismatch)
if (ok && hasTimeFixedBlocks) {
  process.exit(2)
} else if (ok) {
  process.exit(0)
} else {
  process.exit(1)
}
