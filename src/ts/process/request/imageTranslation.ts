export function buildImageTranslationRequest(mode: 'auto' | 'manual', prompt: string, selLang: string, data: string) {
    const schema = mode === 'auto' ? {
        "$schema": "https://json-schema.org/draft/2020-12/schema",
        "additionalProperties": false,
        "type": "ARRAY",
        "items": {
            "type": "object",
            "additionalProperties": false,
            "properties": {
                "y_min": {
                    "type": "number"
                },
                "x_min": {
                    "type": "number"
                },
                "y_max": {
                    "type": "number"
                },
                "x_max": {
                    "type": "number"
                },
                "bg_hex_color": {
                    "type": "string"
                },
                "text_hex_color": {
                    "type": "string"
                },
                "content": {
                    "type": "string"
                },
                "translation": {
                    "type": "string"
                }
            },
            "required": [
                "y_min",
                "x_min",
                "y_max",
                "x_max",
                "content",
                "translation",
                "bg_hex_color",
                "text_hex_color"
            ]
        },
    } : {
        '$schema': 'https://json-schema.org/draft/2020-12/schema',
        'type': 'object',
        'additionalProperties': false,
        'properties': {
            'content': {
                'type': 'string'
            },
            'translation': {
                'type': 'string'
            },
            "bg_hex_color": {
                "type": "string"
            },
            "text_hex_color": {
                "type": "string"
            },
        },
        "required": [
            'content',
            'translation',
            'bg_hex_color',
            'text_hex_color'
        ]
    }
    return {
        formated: [{
            role: 'user' as const,
            content: prompt.replace('{{slot}}', selLang),
            multimodals: [{
                type: 'image' as const,
                base64: data,
            }],
        }],
        bias: {},
        noMultiGen: true,
        schema: JSON.stringify(schema),
        // The stored extraction key belongs to the stored schema. The caller reads this reply as a whole.
        extractJson: '',
    }
}
