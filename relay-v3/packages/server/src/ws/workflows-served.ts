import type { GlobalStore } from '@relay-v3/storage';
import { CodedError, type ProjectServices } from './project-served';

/** The `projectWorkflows` view, read from `global.db` alone: a cold project's engine is never woken for it. */
export const workflowServices = (store: GlobalStore): Pick<ProjectServices, 'views'> => ({
  views: {
    projectWorkflows: async (projectId) => {
      if (store.projects.get(projectId) === undefined) throw new CodedError('notFound', `No project ${projectId}`);
      return { name: 'projectWorkflows', value: { workflows: store.workflows.list(projectId) } };
    },
  },
});
