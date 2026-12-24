// The two factories bootstrap binds a task's drives with. (Called `taskDriveLegacy` until RFC-737, after the service file it
// once stood in for; that file is gone since RFC-478.)

export { createTaskDriveCoordinatorFactory } from '../application/drive/taskDriveCoordinatorFactory'

export { createRoomContinuation } from '../application/drive/roomContinuation'
