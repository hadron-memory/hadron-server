/**
 * #6253 — every schema coordinate of an SDL, one per line, sorted: a named type (`Type`), a field or input
 * field (`Type.field`), an argument (`Type.field(arg:)`), an enum value (`Enum.VALUE`) and a union member
 * (`Union|Member`). Built-in scalars and introspection types are left out. The schema-removal pin compares a
 * frozen copy of main's coordinates with the live schema's, so the names one slice removes are stated exactly
 * and nothing else leaves by accident.
 */
import {
  buildSchema,
  isEnumType,
  isInputObjectType,
  isInterfaceType,
  isIntrospectionType,
  isObjectType,
  isSpecifiedScalarType,
  isUnionType,
} from 'graphql';

export function schemaCoordinates(sdl: string): string[] {
  const schema = buildSchema(sdl);
  const out: string[] = [];
  for (const type of Object.values(schema.getTypeMap())) {
    if (isIntrospectionType(type) || isSpecifiedScalarType(type)) continue;
    out.push(type.name);
    if (isObjectType(type) || isInterfaceType(type)) {
      for (const field of Object.values(type.getFields())) {
        out.push(`${type.name}.${field.name}`);
        for (const arg of field.args) out.push(`${type.name}.${field.name}(${arg.name}:)`);
      }
    } else if (isInputObjectType(type)) {
      for (const field of Object.values(type.getFields())) out.push(`${type.name}.${field.name}`);
    } else if (isEnumType(type)) {
      for (const value of type.getValues()) out.push(`${type.name}.${value.name}`);
    } else if (isUnionType(type)) {
      for (const member of type.getTypes()) out.push(`${type.name}|${member.name}`);
    }
  }
  return out.sort();
}
