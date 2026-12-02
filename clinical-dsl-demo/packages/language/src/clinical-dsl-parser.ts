import { createParser, LangiumParser, type AstNode, type LangiumCoreServices, type ParserOptions, type ParseResult } from 'langium';
import { isMedication, isModel } from './generated/ast.js';
import { readProductReference } from './product-reference.js';

/** Give all AST consumers the same product identity on parse, including local preview and CLI export. */
class ClinicalDslParser extends LangiumParser {
    override parse<T extends AstNode = AstNode>(input: string, options: ParserOptions = {}): ParseResult<T> {
        const result = super.parse<T>(input, options);
        const value = result.value;
        for (const medication of isModel(value) ? value.medication : isMedication(value) ? [value] : []) {
            const binding = readProductReference(medication);
            if (binding.status === 'selected') {
                medication.rxcui = binding.product.rxcui;
                medication.productName = binding.product.display;
                medication.rxnormRelease = binding.product.release;
            }
        }
        return result;
    }
}

export function createClinicalDslParser(services: LangiumCoreServices): LangiumParser {
    const parser = createParser(services.Grammar, new ClinicalDslParser(services), services.parser.Lexer.definition);
    parser.finalize();
    return parser;
}
