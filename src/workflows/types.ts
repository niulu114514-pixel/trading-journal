export type MaintenanceAction =
  | 'backup'
  | 'verify_backup'
  | 'restore_backup'
  | 'export_backup'
  | 'import_backup'
  | 'delete_folder'
  | 'reconcile_images'
  | 'gc_backup_objects'
  | 'discipline_review'
  | 'discipline_single_analysis'
  | 'discipline_upload_note'
  | 'scheduled_task'

export type BackupWorkflowParams = {
  action?: MaintenanceAction
  backupId?: string
  jobId?: string
  folderId?: number
  tradeId?: number
  date?: string
  label?: string
  retention?: number
  scheduled?: boolean
  scheduledRunId?: string
}
