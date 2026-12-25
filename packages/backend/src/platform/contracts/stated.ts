// RFC-739: how an assembly fills an interface that has optional members.

/**
 * The same members with none left out: what is not provided is written down as `undefined`. A member that is forgotten, or
 * added to the interface later, does not compile until the assembly has given its answer.
 */
export type Stated<Members> = { [Member in keyof Required<Members>]: Members[Member] }
