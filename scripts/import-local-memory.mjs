import { importLocalMemoryPackage } from '../server/localMemoryImport.mjs'

const [dbPath, sourcePath, expectedDigest, version, title, ...extra] = process.argv.slice(2)
if (!dbPath || !sourcePath || !expectedDigest || !version || !title || extra.length) {
  console.error('Usage: node scripts/import-local-memory.mjs ABS_DB ABS_SOURCE EXPECTED_SHA256 VERSION TITLE')
  process.exitCode = 2
} else {
  try {
    console.log(JSON.stringify(importLocalMemoryPackage({ dbPath, sourcePath, expectedDigest, version, title })))
  } catch {
    // Errors may contain private filesystem paths. Do not echo arguments or raw exceptions.
    console.error('Import not completed; check the existing PsykChat database, UTF-8 source and expected SHA-256.')
    process.exitCode = 1
  }
}
