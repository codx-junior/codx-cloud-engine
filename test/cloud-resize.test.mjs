// Pure rules for the console's vertical resize.
import test from 'node:test'
import assert from 'node:assert/strict'
import { memoryCapacityProblem, resizeProblem, resizedSpec } from '../lib/resize.mjs'

const big = { id: 10, server_type_id: 10, cpus: 4, memory: 8, disk: 80 }
const small = { id: 8, name: 'medium', cores: 2, memory: 4, disk: 40 }

test('resizeProblem accepts a different size and keeps the disk', () => {
  assert.equal(resizeProblem(big, small), '')
  assert.deepEqual(resizedSpec(big, small), { cpus: 2, memory: 4, disk: 80 })
})

test('resizeProblem refuses the same resources and an unknown type', () => {
  assert.match(resizeProblem(big, { id: 10, cores: 4, memory: 8 }), /already/)
  assert.match(resizeProblem(big, null), /unknown/)
  assert.match(resizeProblem(big, { id: 8, cores: 0, memory: 4 }), /no vCPU/)
  assert.match(resizeProblem(big, { id: 8, cores: 2, memory: 0 }), /no RAM/)
})

test('memoryCapacityProblem guards the host budget for upscales', () => {
  assert.equal(
    memoryCapacityProblem(big, small, { totalMb: 32768, otherMb: 8192, reserveMb: 2048 }),
    ''
  )
  assert.match(
    memoryCapacityProblem(big, { id: 12, memory: 16 }, { totalMb: 16384, otherMb: 8192, reserveMb: 2048 }),
    /not enough host RAM/
  )
  assert.equal(memoryCapacityProblem(big, small, { totalMb: null }), '')
})
