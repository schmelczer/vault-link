export default {
    meta: {
        type: "layout",
        schema: [],
        messages: {
            order: "Place exported function {{name}} before private helper {{helper}}."
        }
    },

    create(context) {
        return {
            Program: checkOrder,
            SvelteScriptElement: checkOrder
        };

        function checkOrder({ body }) {
            const exported = exportedNames(body);
            let helper;

            for (const statement of body) {
                const value = commonJSExport(statement);
                const direct =
                    value !== undefined ||
                    statement.type === "ExportNamedDeclaration" ||
                    statement.type === "ExportDefaultDeclaration";
                const declaration = direct
                    ? (value ?? statement.declaration)
                    : statement;

                if (!declaration) {
                    continue;
                }

                for (const { node, name } of functions(declaration)) {
                    if (!direct && !exported.has(name)) {
                        helper ??= name;
                    } else if (helper) {
                        context.report({
                            node,
                            messageId: "order",
                            data: { name, helper }
                        });
                    }
                }
            }
        }
    }
};

function exportedNames(body) {
    const names = new Set();

    for (const statement of body) {
        if (
            statement.type === "ExportNamedDeclaration" &&
            !statement.source &&
            statement.exportKind !== "type"
        ) {
            for (const specifier of statement.specifiers) {
                if (specifier.exportKind !== "type") {
                    names.add(specifier.local.name);
                }
            }
        }

        const value =
            statement.type === "ExportDefaultDeclaration"
                ? statement.declaration
                : commonJSExport(statement);

        if (value?.type === "Identifier") {
            names.add(value.name);
        }

        if (value?.type === "ObjectExpression") {
            for (const property of value.properties) {
                if (property.value?.type === "Identifier") {
                    names.add(property.value.name);
                }
            }
        }
    }

    return names;
}

function commonJSExport(statement) {
    const expression = statement.expression;

    if (
        expression?.type !== "AssignmentExpression" ||
        expression.operator !== "="
    ) {
        return;
    }

    const { left, right } = expression;

    if (
        left.type === "MemberExpression" &&
        (left.object.name === "exports" ||
            isModuleExports(left) ||
            isModuleExports(left.object))
    ) {
        return right;
    }
}

function isModuleExports(node) {
    return (
        node.type === "MemberExpression" &&
        node.object.name === "module" &&
        node.property.name === "exports"
    );
}

function* functions(declaration) {
    if (isFunction(declaration)) {
        yield { node: declaration, name: declaration.id?.name ?? "default" };
    }

    if (declaration.type === "VariableDeclaration") {
        for (const node of declaration.declarations) {
            if (node.id.type === "Identifier" && isFunction(node.init)) {
                yield { node, name: node.id.name };
            }
        }
    }
}

function isFunction(node) {
    while (
        [
            "TSAsExpression",
            "TSSatisfiesExpression",
            "TSNonNullExpression",
            "TSTypeAssertion"
        ].includes(node?.type)
    ) {
        node = node.expression;
    }

    return [
        "FunctionDeclaration",
        "FunctionExpression",
        "ArrowFunctionExpression"
    ].includes(node?.type);
}
