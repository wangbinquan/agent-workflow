// RFC-664 (RFC-294 S17 batch 8) — the doctor's sealed repository URL read, implemented on source control's own table;
// bootstrap binds it to system-operations' `DoctorRepositoryCredentialsPort` (the two contexts import nothing of each other).
export { listSealedRepositoryUrls } from '../infrastructure/sealedRepositoryUrls'
