import {checkSecrets, officeFormat, readOfficeBytes, writeOfficeBytes} from './files.js';
import {OfficePackage} from './office-package.js';
import {loadOffice, prepareOfficeEdit} from './office-model.js';

export async function readOfficeFile(handle,reserveBytes,guard=async()=>{}) {
  await guard();
  const raw=await readOfficeBytes(handle,reserveBytes);
  const model=await loadOffice(new OfficePackage(raw.data),officeFormat(handle.name),checkSecrets,guard);
  await guard();
  return {raw,model,bytes:raw.bytes,text:model.units.map(u=>'['+u.id+'] '+u.text).join('\n')};
}
export async function stageOffice(snapshot,edits) {return prepareOfficeEdit(snapshot.model,edits);}
export async function saveOffice(handle,snapshot,plan,guard) {
  return writeOfficeBytes(handle,snapshot.raw,plan.bytes,guard);
}
