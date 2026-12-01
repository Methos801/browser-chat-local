import type {WorkRoute} from "./workTypes";
import type { ModelRole, RoleAssignment, RoleUpdate, RoleData, RolePin } from "./modelRoleTypes";

export interface ModelRoleBridge {
  listModelRoles():Promise<RoleAssignment[]>;
  getModelRole(role:ModelRole):Promise<RoleAssignment>;
  previewModelRole(role:ModelRole,version:number,inputs:RoleData[],route?:WorkRoute):Promise<RolePin>;
  saveModelRole(update:RoleUpdate):Promise<RoleAssignment>;
}
