'use strict';

// L1: 环形队列与双端队列
export { Queue, Deque } from './lib/queue';
export type { QueueOptions, QueueLike } from './lib/queue';

// L1: 对象回收池
export { ObjectRecycler } from './lib/object-recycler';
export type { ObjectRecyclerOptions } from './lib/object-recycler';

// L2: 强类型事件总线
export {
    EventEmitter,
    EventTimeoutError,
    EventAbortError,
} from './lib/event';
export type {
    DefaultEventMap,
    EventListener,
    EventEmitterOptions,
    WaitForOptions,
} from './lib/event';

// L3: 并发任务管理器
export {
    TaskManager,
    TaskTimeoutError,
    TaskAbortError,
} from './lib/task-queue';
export type {
    TaskManagerState,
    TaskManagerOptions,
    ManagedTaskContext,
    ManagedTask,
    AddTaskOptions,
    TaskProgressSnapshot,
    TaskManagerEventMap,
} from './lib/task-queue';

// L3: 依赖拓扑调度器
export {
    TaskScheduler,
    TaskNotFoundError,
    CyclicDependencyError,
    UnmetDependencyError,
    TaskStateLockError,
} from './lib/task-scheduler';
export type {
    TaskNodeState,
    ErrorPolicy,
    ScheduleOptions,
    TaskSchedulerOptions,
    DefaultTaskMap,
    TaskContext,
    TaskDefinition,
} from './lib/task-scheduler';

// L3: 可撤销动作队列
export { ActionQueue, CompositeCommand } from './lib/action-queue';
export type {
    ActionCommand,
    BatchOptions,
    ActionQueueOptions,
    ActionQueueSnapshot,
    ActionQueueListener,
    ActionTransaction,
} from './lib/action-queue';
