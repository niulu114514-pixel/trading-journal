export type MaintenanceAction =
  | 'backup'
  | 'verify_backup'
  | 'restore_backup'
  | 'export_backup'
  | 'import_backup'
  | 'delete_folder'
  | 'reconcile_images'
  | 'gc_backup_objects';

export type BackupWorkflowParams = {
  action?: MaintenanceAction;
  backupId?: string;
  jobId?: string;
  folderId?: number;
  label?: string;
  retention?: number;
  scheduled?: boolean;
};
