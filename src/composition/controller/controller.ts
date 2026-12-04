import { findGraph } from '../../modules/core/controller/operations/findGraph.js';
import { updateNode } from '../../modules/core/controller/operations/updateNode.js';
import { createNode } from '../../modules/core/controller/operations/createNode.js';
import { startup } from '../../tools/gh/controller/startup.js';
import { syncGraphFromGithub } from '../../tools/gh/integrations/github/syncGraphFromGithub.js';

export const controller = {
  startup,
  operations: {
    syncGraphFromGithub,
    findGraph,
    createNode,
    updateNode,
  },
};
