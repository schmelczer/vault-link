export default {
    meta: {
        type: "suggestion",
        docs: {
            description:
                "Require exported top-level functions before non-exported helpers."
        },
        schema: [],
        messages: {
            exportedFirst:
                "Move this exported function above the non-exported helper functions."
        }
    },

    create(context) {
        return {
            Program(program) {
                const exportedNames = new Set();
                const functions = [];

                // Resolve local export lists before checking declaration order.
                for (const statement of program.body) {
                    if (
                        statement.type === "ExportNamedDeclaration" &&
                        !statement.source &&
                        statement.exportKind !== "type"
                    ) {
                        for (const specifier of statement.specifiers) {
                            if (specifier.exportKind !== "type") {
                                exportedNames.add(specifier.local.name);
                            }
                        }
                    } else if (
                        statement.type === "ExportDefaultDeclaration" &&
                        statement.declaration.type === "Identifier"
                    ) {
                        exportedNames.add(statement.declaration.name);
                    }
                }

                for (const statement of program.body) {
                    const isExport =
                        statement.type === "ExportNamedDeclaration" ||
                        statement.type === "ExportDefaultDeclaration";
                    const declaration = isExport
                        ? statement.declaration
                        : statement;

                    if (!declaration) {
                        continue;
                    }

                    if (
                        declaration.type === "FunctionDeclaration" ||
                        declaration.type === "TSDeclareFunction" ||
                        (isExport &&
                            (declaration.type === "ArrowFunctionExpression" ||
                                declaration.type === "FunctionExpression"))
                    ) {
                        functions.push({
                            node: declaration,
                            exported:
                                isExport ||
                                exportedNames.has(declaration.id?.name)
                        });
                    } else if (declaration.type === "VariableDeclaration") {
                        for (const variable of declaration.declarations) {
                            let initializer = variable.init;

                            while (
                                initializer &&
                                [
                                    "TSAsExpression",
                                    "TSSatisfiesExpression",
                                    "TSTypeAssertion",
                                    "TSNonNullExpression"
                                ].includes(initializer.type)
                            ) {
                                initializer = initializer.expression;
                            }

                            if (
                                initializer?.type ===
                                    "ArrowFunctionExpression" ||
                                initializer?.type === "FunctionExpression"
                            ) {
                                functions.push({
                                    node: variable,
                                    exported:
                                        isExport ||
                                        exportedNames.has(variable.id.name)
                                });
                            }
                        }
                    }
                }

                let seenHelper = false;

                for (const { node, exported } of functions) {
                    if (!exported) {
                        seenHelper = true;
                    } else if (seenHelper) {
                        context.report({ node, messageId: "exportedFirst" });
                    }
                }
            }
        };
    }
};
