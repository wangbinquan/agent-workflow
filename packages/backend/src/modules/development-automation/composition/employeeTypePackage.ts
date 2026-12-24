// Bootstrap's entry (RFC-294: bootstrap takes a module through its composition): the type package bootstrap registers with
// digital-employee and the values it wires into digital-employee and execution-contract. Module code and tests take the
// latter from `../application/employeeTypePackage`.
export {
  developmentEmployeeRuntimeCodec,
  developmentExecutionContractRegistrations,
  developmentImplicitAgentContractDeclarations,
} from '../application/employeeTypePackage'
export { developmentEmployeeTypePackage } from '../application/employeeTypePackageRegistration'
